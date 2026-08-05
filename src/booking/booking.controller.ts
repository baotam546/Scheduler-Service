import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  AppointmentWithRelations,
  BookingOutcome,
  BookingService,
} from './booking.service';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { ResourcesService } from '../resources/resources.service';
import { localDayRange } from '../availability/window';
import { ValidationError } from '../common/errors';

export const createAppointmentSchema = z.object({
  customerId: z.string().min(1),
  vehicleId: z.string().min(1),
  dealershipId: z.string().min(1),
  serviceTypeId: z.string().min(1),
  desiredStart: z.string().datetime({ offset: true }),
});

export type CreateAppointmentDto = z.infer<typeof createAppointmentSchema>;

export const listAppointmentsQuerySchema = z.object({
  dealershipId: z.string().min(1).optional(),
  technicianId: z.string().min(1).optional(),
  bayId: z.string().min(1).optional(),
  customerId: z.string().min(1).optional(),
  /**
   * Default CONFIRMED: cancelled rows no longer hold a slot, so including them
   * in a board by default would show freed capacity as busy. `ALL` is for an
   * audit view that wants the cancellations too.
   */
  status: z.enum(['CONFIRMED', 'CANCELLED', 'ALL']).default('CONFIRMED'),
  /** One local business day at `dealershipId`. Mutually exclusive with from/to. */
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
    .optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().positive().max(500).optional(),
});

export type ListAppointmentsQuery = z.infer<typeof listAppointmentsQuerySchema>;

@Controller('appointments')
export class BookingController {
  constructor(
    private readonly booking: BookingService,
    private readonly resources: ResourcesService,
  ) {}

  /**
   * 201 on a fresh booking, 200 on an idempotent replay — the status itself
   * tells a retrying client whether it created something, and the
   * `Idempotent-Replay` header makes it explicit.
   */
  @Post()
  async create(
    @Body(new ZodValidationPipe(createAppointmentSchema)) body: CreateAppointmentDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const outcome = await this.booking.book({
      customerId: body.customerId,
      vehicleId: body.vehicleId,
      dealershipId: body.dealershipId,
      serviceTypeId: body.serviceTypeId,
      desiredStart: new Date(body.desiredStart),
      idempotencyKey: idempotencyKey?.trim() || undefined,
    });

    res.status(outcome.replayed ? 200 : 201);
    res.setHeader('Idempotent-Replay', String(outcome.replayed));
    return this.present(outcome);
  }

  /**
   * The read model behind every board in the UI: a technician's day, a shop's
   * queue, a customer's history. Declared before `:id` so the empty path is not
   * swallowed by the parameterised route.
   */
  @Get()
  async list(@Query(new ZodValidationPipe(listAppointmentsQuerySchema)) query: ListAppointmentsQuery) {
    const range = await this.resolveRange(query);

    const appointments = await this.booking.list({
      dealershipId: query.dealershipId,
      technicianId: query.technicianId,
      bayId: query.bayId,
      customerId: query.customerId,
      status: query.status === 'ALL' ? undefined : query.status,
      from: range.from,
      to: range.to,
      limit: query.limit,
    });

    return {
      count: appointments.length,
      appointments: appointments.map((a) => this.presentDetail(a)),
    };
  }

  /**
   * `date` is a local business day, not a UTC one, so it can only be resolved
   * against a specific shop's timezone — a Chicago Monday and a UTC Monday are
   * six hours apart, which is enough to move an early appointment onto the wrong
   * board. Requiring `dealershipId` alongside it is what makes the answer
   * well-defined; `from`/`to` stay available for callers that already know the
   * absolute instants they want.
   */
  private async resolveRange(query: ListAppointmentsQuery): Promise<{ from?: Date; to?: Date }> {
    if (!query.date) {
      return {
        from: query.from ? new Date(query.from) : undefined,
        to: query.to ? new Date(query.to) : undefined,
      };
    }
    if (!query.dealershipId) {
      throw new ValidationError('Request failed validation', [
        { path: 'date', message: 'date requires dealershipId to resolve the local business day' },
      ]);
    }

    const dealership = await this.resources.getDealershipOrThrow(query.dealershipId);
    const day = localDayRange(query.date, dealership.timezone);
    return { from: day.start, to: day.end };
  }

  @Get(':id')
  async get(@Param('id') id: string) {
    return this.presentDetail(await this.booking.findById(id));
  }

  @Delete(':id')
  @HttpCode(200)
  async cancel(@Param('id') id: string) {
    const appointment = await this.booking.cancel(id);
    return {
      appointmentId: appointment.id,
      status: appointment.status,
      cancelledAt: appointment.cancelledAt?.toISOString() ?? null,
    };
  }

  /**
   * The full row, with each reference expanded to the name a person would read.
   *
   * The raw IDs are kept alongside the names: the UI groups and filters by ID
   * and only ever displays the name, so dropping either half would push a
   * lookup back onto the client.
   */
  private presentDetail(appointment: AppointmentWithRelations) {
    return {
      appointmentId: appointment.id,
      status: appointment.status,
      customerId: appointment.customerId,
      customerName: appointment.customer.name,
      vehicleId: appointment.vehicleId,
      vehicle: {
        id: appointment.vehicle.id,
        vin: appointment.vehicle.vin,
        make: appointment.vehicle.make,
        model: appointment.vehicle.model,
        year: appointment.vehicle.year,
      },
      dealershipId: appointment.dealershipId,
      dealershipName: appointment.dealership.name,
      timezone: appointment.dealership.timezone,
      serviceTypeId: appointment.serviceTypeId,
      serviceTypeName: appointment.serviceType.name,
      durationMinutes: appointment.serviceType.durationMinutes,
      technicianId: appointment.technicianId,
      technicianName: appointment.technician.name,
      bayId: appointment.bayId,
      bayName: appointment.bay.name,
      window: {
        start: appointment.startAt.toISOString(),
        end: appointment.endAt.toISOString(),
      },
      createdAt: appointment.createdAt.toISOString(),
      cancelledAt: appointment.cancelledAt?.toISOString() ?? null,
    };
  }

  private present(outcome: BookingOutcome) {
    const { appointment, window } = outcome;
    return {
      appointmentId: appointment.id,
      status: appointment.status,
      customerId: appointment.customerId,
      vehicleId: appointment.vehicleId,
      dealershipId: appointment.dealershipId,
      serviceTypeId: appointment.serviceTypeId,
      technicianId: appointment.technicianId,
      bayId: appointment.bayId,
      window: {
        start: window.start.toISOString(),
        end: window.end.toISOString(),
      },
    };
  }
}
