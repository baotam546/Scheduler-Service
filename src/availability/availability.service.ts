import { Injectable, Logger } from '@nestjs/common';
import { Dealership, ServiceType } from '@prisma/client';
import { PrismaService } from '../db/prisma.service';
import { ResourcesService } from '../resources/resources.service';
import { CatalogService } from '../catalog/catalog.service';
import { ReasonCode, UnprocessableError } from '../common/errors';
import { TimeWindow, checkBusinessHours, computeWindow } from './window';
import {
  BookedInterval,
  CandidatePair,
  buildCandidatePairs,
  isFree,
  rankResources,
} from './ranking';
import { AvailabilityCache } from './availability.cache';
import { MetricsService } from '../metrics/metrics.service';

export interface AvailabilityRequest {
  dealershipId: string;
  serviceTypeId: string;
  desiredStart: Date;
}

export interface AvailabilityResult {
  dealership: Dealership;
  serviceType: ServiceType;
  window: TimeWindow;
  candidates: CandidatePair[];
  /** Why the candidate list is empty; null when candidates were found. */
  unavailableReason: ReasonCode | null;
}

/**
 * A confirmed appointment can only be blocked by another *confirmed* one, and
 * services are short relative to a day, so a one-day margin around the requested
 * window captures every appointment that could overlap it or sit adjacent to it.
 */
const SCAN_MARGIN_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class AvailabilityService {
  private readonly logger = new Logger(AvailabilityService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly resources: ResourcesService,
    private readonly catalog: CatalogService,
    private readonly cache: AvailabilityCache,
    private readonly metrics: MetricsService,
  ) {}

  /**
   * Answers "who could take this job", not "who gets it". The result is a
   * best-first list of legal (technician, bay) pairs; it is advisory by
   * definition, because another request may confirm one of these pairs a
   * millisecond later. Booking re-checks inside its transaction, and the
   * database constraint is the final word.
   */
  async find(request: AvailabilityRequest): Promise<AvailabilityResult> {
    const dealership = await this.resources.getDealershipOrThrow(request.dealershipId);
    const serviceType = await this.catalog.getServiceTypeOrThrow(request.serviceTypeId);

    if (serviceType.dealershipId !== dealership.id) {
      throw new UnprocessableError(
        ReasonCode.SERVICE_TYPE_WRONG_DEALERSHIP,
        `Service type '${serviceType.id}' is not offered by dealership '${dealership.id}'`,
      );
    }

    const window = computeWindow(request.desiredStart, serviceType.durationMinutes);

    const violation = checkBusinessHours(window, dealership);
    if (violation) {
      throw new UnprocessableError(
        ReasonCode.OUTSIDE_BUSINESS_HOURS,
        `Requested window falls outside ${dealership.name} business hours ` +
          `(${dealership.openTime}–${dealership.closeTime} ${dealership.timezone}): ${violation}`,
        { violation },
      );
    }

    const startedAt = process.hrtime.bigint();
    const cached = await this.cache.get(dealership.id, serviceType.id, window);
    if (cached) {
      this.observeSearch(startedAt, 'hit');
      return {
        dealership,
        serviceType,
        window,
        // Dates survive the JSON round-trip as strings; candidates carry only
        // ids, names and a score, so nothing needs rehydrating.
        candidates: cached.candidates,
        unavailableReason: cached.unavailableReason,
      };
    }

    const [technicians, bays, bookings] = await Promise.all([
      this.resources.findQualifiedTechnicians(dealership.id, serviceType.requiredSkill),
      this.resources.findActiveBays(dealership.id),
      this.loadBookingsAround(dealership.id, window),
    ]);

    if (technicians.length === 0) {
      return this.empty(dealership, serviceType, window, ReasonCode.NO_TECHNICIAN_AVAILABLE, startedAt);
    }
    if (bays.length === 0) {
      return this.empty(dealership, serviceType, window, ReasonCode.NO_BAY_AVAILABLE, startedAt);
    }

    const byTechnician = groupBy(bookings, (b) => b.technicianId);
    const byBay = groupBy(bookings, (b) => b.bayId);

    const freeTechnicians = technicians.filter((t) => isFree(byTechnician.get(t.id) ?? [], window));
    const freeBays = bays.filter((b) => isFree(byBay.get(b.id) ?? [], window));

    if (freeTechnicians.length === 0) {
      return this.empty(dealership, serviceType, window, ReasonCode.NO_TECHNICIAN_AVAILABLE, startedAt);
    }
    if (freeBays.length === 0) {
      return this.empty(dealership, serviceType, window, ReasonCode.NO_BAY_AVAILABLE, startedAt);
    }

    const rankedTechnicians = rankResources(
      freeTechnicians,
      (t) => byTechnician.get(t.id) ?? [],
      window,
    );
    const rankedBays = rankResources(freeBays, (b) => byBay.get(b.id) ?? [], window);

    const candidates = buildCandidatePairs(rankedTechnicians, rankedBays);

    this.logger.debug(
      `availability ${dealership.id}/${serviceType.id} ${window.start.toISOString()} -> ` +
        `${candidates.length} candidate pair(s)`,
    );

    await this.cache.set(dealership.id, serviceType.id, window, {
      candidates,
      unavailableReason: null,
    });
    this.observeSearch(startedAt, 'miss');

    return { dealership, serviceType, window, candidates, unavailableReason: null };
  }

  private observeSearch(startedAt: bigint, cache: 'hit' | 'miss'): void {
    const seconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
    this.metrics.availabilityDuration.observe({ cache }, seconds);
  }

  private async loadBookingsAround(
    dealershipId: string,
    window: TimeWindow,
  ): Promise<BookedInterval[]> {
    return this.prisma.appointment.findMany({
      where: {
        dealershipId,
        status: 'CONFIRMED',
        startAt: { lt: new Date(window.end.getTime() + SCAN_MARGIN_MS) },
        endAt: { gt: new Date(window.start.getTime() - SCAN_MARGIN_MS) },
      },
      select: { technicianId: true, bayId: true, startAt: true, endAt: true },
    });
  }

  private empty(
    dealership: Dealership,
    serviceType: ServiceType,
    window: TimeWindow,
    reason: ReasonCode,
    startedAt: bigint,
  ): AvailabilityResult {
    // "Nobody is free" is cached too — it is the answer a full shop returns to
    // every client refreshing the same slot, and it expires on the next booking
    // or cancellation like any other entry.
    void this.cache.set(dealership.id, serviceType.id, window, {
      candidates: [],
      unavailableReason: reason,
    });
    this.observeSearch(startedAt, 'miss');
    return { dealership, serviceType, window, candidates: [], unavailableReason: reason };
  }
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const bucket = map.get(k);
    if (bucket) bucket.push(item);
    else map.set(k, [item]);
  }
  return map;
}
