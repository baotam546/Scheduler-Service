import { Injectable } from '@nestjs/common';
import { ServiceType } from '@prisma/client';
import { PrismaService } from '../db/prisma.service';
import { NotFoundError, ReasonCode } from '../common/errors';

/**
 * Source of truth for what a dealership sells and how long it takes.
 *
 * Duration lives here, not in the booking request, so a client can never widen
 * or shrink the window it occupies — the booking service always derives
 * [start, start + duration) from this record.
 */
@Injectable()
export class CatalogService {
  constructor(private readonly prisma: PrismaService) {}

  async listServiceTypes(dealershipId: string): Promise<ServiceType[]> {
    const dealership = await this.prisma.dealership.findUnique({ where: { id: dealershipId } });
    if (!dealership) {
      throw new NotFoundError(
        ReasonCode.DEALERSHIP_NOT_FOUND,
        `Dealership '${dealershipId}' not found`,
      );
    }
    return this.prisma.serviceType.findMany({
      where: { dealershipId },
      orderBy: { name: 'asc' },
    });
  }

  async getServiceTypeOrThrow(id: string): Promise<ServiceType> {
    const serviceType = await this.prisma.serviceType.findUnique({ where: { id } });
    if (!serviceType) {
      throw new NotFoundError(ReasonCode.SERVICE_TYPE_NOT_FOUND, `Service type '${id}' not found`);
    }
    return serviceType;
  }
}
