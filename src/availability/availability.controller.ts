import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { AvailabilityService } from './availability.service';
import { ZodValidationPipe } from '../common/zod-validation.pipe';

export const availabilityQuerySchema = z.object({
  dealershipId: z.string().min(1),
  serviceTypeId: z.string().min(1),
  /** ISO-8601 instant, e.g. 2025-02-01T09:00:00Z. */
  start: z.string().datetime({ offset: true }),
});

export type AvailabilityQuery = z.infer<typeof availabilityQuerySchema>;

@Controller('availability')
export class AvailabilityController {
  constructor(private readonly availability: AvailabilityService) {}

  /**
   * 200 with `available: false` rather than 404/409 — "nobody is free at 09:00"
   * is a successful answer to the question the client asked, and the accompanying
   * `reason` tells the UI whether to suggest another time (no technician) or
   * another day (no bay).
   */
  @Get()
  async check(@Query(new ZodValidationPipe(availabilityQuerySchema)) query: AvailabilityQuery) {
    const result = await this.availability.find({
      dealershipId: query.dealershipId,
      serviceTypeId: query.serviceTypeId,
      desiredStart: new Date(query.start),
    });

    return {
      dealershipId: result.dealership.id,
      serviceTypeId: result.serviceType.id,
      window: {
        start: result.window.start.toISOString(),
        end: result.window.end.toISOString(),
        durationMinutes: result.serviceType.durationMinutes,
      },
      available: result.candidates.length > 0,
      reason: result.unavailableReason,
      candidateCount: result.candidates.length,
      candidates: result.candidates,
    };
  }
}
