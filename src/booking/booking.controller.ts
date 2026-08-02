import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { BookingOutcome, BookingService } from './booking.service';
import { ZodValidationPipe } from '../common/zod-validation.pipe';

export const createAppointmentSchema = z.object({
  customerId: z.string().min(1),
  vehicleId: z.string().min(1),
  dealershipId: z.string().min(1),
  serviceTypeId: z.string().min(1),
  desiredStart: z.string().datetime({ offset: true }),
});

export type CreateAppointmentDto = z.infer<typeof createAppointmentSchema>;

@Controller('appointments')
export class BookingController {
  constructor(private readonly booking: BookingService) {}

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

  @Get(':id')
  async get(@Param('id') id: string) {
    const appointment = await this.booking.findById(id);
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
        start: appointment.startAt.toISOString(),
        end: appointment.endAt.toISOString(),
      },
      createdAt: appointment.createdAt.toISOString(),
      cancelledAt: appointment.cancelledAt?.toISOString() ?? null,
    };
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
