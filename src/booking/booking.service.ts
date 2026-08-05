import { Injectable, Logger } from '@nestjs/common';
import { Appointment, AppointmentStatus, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService, isOverlapViolation, pgErrorInfo } from '../db/prisma.service';
import { AvailabilityService } from '../availability/availability.service';
import { CandidatePair } from '../availability/ranking';
import { TimeWindow } from '../availability/window';
import { ConflictError, NotFoundError, ReasonCode, UnprocessableError } from '../common/errors';
import { LockService, bayLockKey, techLockKey } from './locks';
import { AvailabilityCache } from '../availability/availability.cache';
import { MetricsService } from '../metrics/metrics.service';
import { AppException } from '../common/errors';

export interface BookingRequest {
  customerId: string;
  vehicleId: string;
  dealershipId: string;
  serviceTypeId: string;
  desiredStart: Date;
  idempotencyKey?: string;
}

export interface BookingOutcome {
  appointment: Appointment;
  window: TimeWindow;
  /** True when this response replays an earlier request carrying the same key. */
  replayed: boolean;
  /** Candidate pairs rejected by a lost race before this one succeeded. */
  contendedAttempts: number;
}

const UNIQUE_VIOLATION = '23505';

/** Caps an unfiltered list request; a single shop-day is far below this. */
const DEFAULT_LIST_LIMIT = 500;

export interface AppointmentFilter {
  dealershipId?: string;
  technicianId?: string;
  bayId?: string;
  customerId?: string;
  status?: AppointmentStatus;
  /** Inclusive lower bound on `startAt`. */
  from?: Date;
  /** Exclusive upper bound on `startAt`. */
  to?: Date;
  limit?: number;
}

/** An appointment with every reference resolved, for listing views. */
export type AppointmentWithRelations = Prisma.AppointmentGetPayload<{
  include: {
    customer: true;
    vehicle: true;
    dealership: true;
    serviceType: true;
    technician: true;
    bay: true;
  };
}>;

/**
 * Raised by the in-transaction re-check when the pair was taken after the
 * availability search. Distinct from ConflictError so the candidate loop can
 * tell "this pair is gone, try the next" apart from "the whole request fails" —
 * treating it as a hard failure would abandon perfectly bookable pairs further
 * down the candidate list.
 */
class RaceLostError extends Error {
  constructor(readonly technicianId: string, readonly bayId: string) {
    super(`Race lost on technician '${technicianId}' / bay '${bayId}'`);
  }
}

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: AvailabilityService,
    private readonly locks: LockService,
    private readonly cache: AvailabilityCache,
    private readonly metrics: MetricsService,
  ) {}

  /**
   * The booking path, in order:
   *
   *   validate references → resolve window → find candidates →
   *   for each candidate: lock → transaction(re-check, insert) → done
   *
   * The invariant "no two confirmed appointments overlap on the same bay or
   * technician" is enforced in three places, deliberately redundant and in
   * increasing order of authority:
   *
   *   1. Availability search filters out resources that are already busy.
   *      Fast, but stale the instant it returns.
   *   2. Redis locks stop concurrent requests from choosing the same pair.
   *      Cheap, but expirable and optional.
   *   3. The PostgreSQL EXCLUDE constraint refuses the row. Slow to reach,
   *      impossible to bypass. THIS is the guarantee; 1 and 2 only reduce how
   *      often we reach it.
   *
   * Because layer 3 is the authority, losing a race is an ordinary control-flow
   * event, not an error: the loop simply advances to the next candidate pair.
   */
  async book(request: BookingRequest): Promise<BookingOutcome> {
    const startedAt = process.hrtime.bigint();
    try {
      const outcome = await this.execute(request);
      // A replay returns an existing appointment; counting it would inflate the
      // business metric with client retries rather than real bookings.
      if (!outcome.replayed) {
        this.metrics.bookingsConfirmed.inc({ dealership_id: request.dealershipId });
      }
      this.observeBooking(startedAt, outcome.replayed ? 'replayed' : 'confirmed');
      return outcome;
    } catch (err) {
      const reason = err instanceof AppException ? err.reason : 'INTERNAL_ERROR';
      this.metrics.bookingRejections.inc({ reason });
      this.observeBooking(startedAt, 'rejected');
      throw err;
    }
  }

  private observeBooking(startedAt: bigint, outcome: string): void {
    const seconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
    this.metrics.bookingDuration.observe({ outcome }, seconds);
  }

  private async execute(request: BookingRequest): Promise<BookingOutcome> {
    if (request.idempotencyKey) {
      const replay = await this.findByIdempotencyKey(request.idempotencyKey);
      if (replay) {
        this.logger.log(
          `idempotent replay of key '${request.idempotencyKey}' -> ${replay.id}`,
        );
        return {
          appointment: replay,
          window: { start: replay.startAt, end: replay.endAt },
          replayed: true,
          contendedAttempts: 0,
        };
      }
    }

    await this.validateCustomerAndVehicle(request.customerId, request.vehicleId);

    // Also resolves the dealership and service type (404) and rejects
    // out-of-hours or cross-dealership requests (422).
    const availability = await this.availability.find({
      dealershipId: request.dealershipId,
      serviceTypeId: request.serviceTypeId,
      desiredStart: request.desiredStart,
    });

    if (availability.candidates.length === 0) {
      throw new ConflictError(
        availability.unavailableReason ?? ReasonCode.SLOT_TAKEN,
        this.describeUnavailable(availability.unavailableReason),
        {
          window: {
            start: availability.window.start.toISOString(),
            end: availability.window.end.toISOString(),
          },
        },
      );
    }

    return this.attemptCandidates(request, availability.window, availability.candidates);
  }

  private async attemptCandidates(
    request: BookingRequest,
    window: TimeWindow,
    candidates: CandidatePair[],
  ): Promise<BookingOutcome> {
    let contendedAttempts = 0;

    for (const candidate of candidates) {
      const held = await this.locks.acquire([
        techLockKey(candidate.technicianId),
        bayLockKey(candidate.bayId),
      ]);

      if (!held) {
        // Another request is mid-booking on this pair. Don't wait — try the next.
        contendedAttempts++;
        this.metrics.lockContention.inc();
        continue;
      }

      try {
        const appointment = await this.insertConfirmed(request, window, candidate);
        await this.cache.invalidate(request.dealershipId);
        this.logger.log(
          `confirmed ${appointment.id} tech=${candidate.technicianId} bay=${candidate.bayId} ` +
            `window=${window.start.toISOString()}/${window.end.toISOString()} ` +
            `contended=${contendedAttempts}`,
        );
        return { appointment, window, replayed: false, contendedAttempts };
      } catch (err) {
        if (err instanceof RaceLostError || isOverlapViolation(err)) {
          // Lost the race between the availability read and the insert — either
          // the in-transaction re-check spotted it, or the database refused the
          // row outright. Both are ordinary contention: take the next pair.
          contendedAttempts++;
          const caughtBy =
            err instanceof RaceLostError ? 're-check' : (pgErrorInfo(err).constraint ?? 'constraint');
          this.metrics.racesLost.inc({ caught_by: caughtBy });
          this.logger.warn(
            `lost race on tech=${candidate.technicianId} bay=${candidate.bayId} ` +
              `(caught by ${caughtBy}); trying next candidate`,
          );
          continue;
        }

        const replay = await this.replayOnDuplicateKey(err, request.idempotencyKey);
        if (replay) return replay;

        throw err;
      } finally {
        await this.locks.release(held);
      }
    }

    throw new ConflictError(
      ReasonCode.SLOT_TAKEN,
      'Every available technician and bay for this window was taken by a concurrent booking',
      { contendedAttempts },
    );
  }

  private async insertConfirmed(
    request: BookingRequest,
    window: TimeWindow,
    candidate: CandidatePair,
  ): Promise<Appointment> {
    return this.prisma.$transaction(async (tx) => {
      // Advisory re-check, not a lock: there is no row to lock for an
      // appointment that does not exist yet, so SELECT ... FOR UPDATE cannot
      // close the gap. This only avoids the cost of an insert that is already
      // doomed; the EXCLUDE constraint below is what actually decides.
      const conflicting = await tx.appointment.count({
        where: {
          status: 'CONFIRMED',
          startAt: { lt: window.end },
          endAt: { gt: window.start },
          OR: [{ technicianId: candidate.technicianId }, { bayId: candidate.bayId }],
        },
      });

      if (conflicting > 0) {
        throw new RaceLostError(candidate.technicianId, candidate.bayId);
      }

      return tx.appointment.create({
        data: {
          id: `a_${randomUUID()}`,
          customerId: request.customerId,
          vehicleId: request.vehicleId,
          dealershipId: request.dealershipId,
          serviceTypeId: request.serviceTypeId,
          technicianId: candidate.technicianId,
          bayId: candidate.bayId,
          startAt: window.start,
          endAt: window.end,
          status: 'CONFIRMED',
          idempotencyKey: request.idempotencyKey ?? null,
        },
      });
    });
  }

  /**
   * Two retries of the same request can arrive concurrently, both miss the
   * initial lookup, and both try to insert. The unique index lets exactly one
   * through; the loser returns the winner's appointment rather than an error,
   * which is the whole point of the key.
   */
  private async replayOnDuplicateKey(
    err: unknown,
    idempotencyKey?: string,
  ): Promise<BookingOutcome | null> {
    if (!idempotencyKey) return null;
    const { code } = pgErrorInfo(err);
    const isDuplicate =
      code === UNIQUE_VIOLATION ||
      (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002');
    if (!isDuplicate) return null;

    const existing = await this.findByIdempotencyKey(idempotencyKey);
    if (!existing) return null;

    return {
      appointment: existing,
      window: { start: existing.startAt, end: existing.endAt },
      replayed: true,
      contendedAttempts: 0,
    };
  }

  private findByIdempotencyKey(idempotencyKey: string): Promise<Appointment | null> {
    return this.prisma.appointment.findFirst({
      where: { idempotencyKey, status: 'CONFIRMED' },
    });
  }

  private async validateCustomerAndVehicle(customerId: string, vehicleId: string): Promise<void> {
    const [customer, vehicle] = await Promise.all([
      this.prisma.customer.findUnique({ where: { id: customerId } }),
      this.prisma.vehicle.findUnique({ where: { id: vehicleId } }),
    ]);

    if (!customer) {
      throw new NotFoundError(ReasonCode.CUSTOMER_NOT_FOUND, `Customer '${customerId}' not found`);
    }
    if (!vehicle) {
      throw new NotFoundError(ReasonCode.VEHICLE_NOT_FOUND, `Vehicle '${vehicleId}' not found`);
    }
    if (vehicle.customerId !== customerId) {
      // 422, not 404: both entities exist, the relationship between them doesn't.
      throw new UnprocessableError(
        ReasonCode.VEHICLE_NOT_OWNED_BY_CUSTOMER,
        `Vehicle '${vehicleId}' does not belong to customer '${customerId}'`,
      );
    }
  }

  async findById(id: string): Promise<AppointmentWithRelations> {
    const appointment = await this.prisma.appointment.findUnique({
      where: { id },
      include: {
        customer: true,
        vehicle: true,
        dealership: true,
        serviceType: true,
        technician: true,
        bay: true,
      },
    });
    if (!appointment) {
      throw new NotFoundError(ReasonCode.APPOINTMENT_NOT_FOUND, `Appointment '${id}' not found`);
    }
    return appointment;
  }

  /**
   * The scheduling board's read model: appointments narrowed by shop, day,
   * technician, bay or customer.
   *
   * Relations are joined here rather than left to the caller because every view
   * that lists appointments needs the human-readable names — a queue showing
   * `t_alice` and `v_maria_civic` is unusable. One query with includes beats the
   * client issuing a fetch per row.
   *
   * `CANCELLED` rows are excluded unless asked for. They are retained for audit
   * and no longer hold their slot, so surfacing them by default would make a
   * freed bay look occupied.
   */
  async list(filter: AppointmentFilter): Promise<AppointmentWithRelations[]> {
    const where: Prisma.AppointmentWhereInput = {
      ...(filter.dealershipId ? { dealershipId: filter.dealershipId } : {}),
      ...(filter.technicianId ? { technicianId: filter.technicianId } : {}),
      ...(filter.bayId ? { bayId: filter.bayId } : {}),
      ...(filter.customerId ? { customerId: filter.customerId } : {}),
      ...(filter.status ? { status: filter.status } : {}),
    };

    // Half-open [from, to) to match the windows themselves: an appointment that
    // ends exactly at midnight belongs to the day that is closing, not the next.
    // An appointment counts as "on" the day it starts, which is total here
    // because business-hours validation forbids a window spanning two days.
    if (filter.from || filter.to) {
      where.startAt = {
        ...(filter.from ? { gte: filter.from } : {}),
        ...(filter.to ? { lt: filter.to } : {}),
      };
    }

    return this.prisma.appointment.findMany({
      where,
      include: {
        customer: true,
        vehicle: true,
        dealership: true,
        serviceType: true,
        technician: true,
        bay: true,
      },
      orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
      take: filter.limit ?? DEFAULT_LIST_LIMIT,
    });
  }

  /**
   * Cancelling flips the status, which drops the row out of the partial
   * EXCLUDE constraints and makes the slot bookable again. The row is kept for
   * audit rather than deleted.
   *
   * Idempotent: cancelling an already-cancelled appointment succeeds.
   */
  async cancel(id: string): Promise<Appointment> {
    const existing = await this.prisma.appointment.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundError(ReasonCode.APPOINTMENT_NOT_FOUND, `Appointment '${id}' not found`);
    }
    if (existing.status === 'CANCELLED') {
      return existing;
    }

    const cancelled = await this.prisma.appointment.update({
      where: { id },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });

    // The slot is bookable again the moment this row leaves the partial
    // constraint, so any cached "no availability" answer is now wrong.
    await this.cache.invalidate(cancelled.dealershipId);

    this.logger.log(
      `cancelled ${id}, freeing tech=${cancelled.technicianId} bay=${cancelled.bayId}`,
    );
    return cancelled;
  }

  private describeUnavailable(reason: ReasonCode | null): string {
    switch (reason) {
      case ReasonCode.NO_TECHNICIAN_AVAILABLE:
        return 'No qualified technician is free for the full service duration';
      case ReasonCode.NO_BAY_AVAILABLE:
        return 'No service bay is free for the full service duration';
      default:
        return 'The requested window is not available';
    }
  }
}
