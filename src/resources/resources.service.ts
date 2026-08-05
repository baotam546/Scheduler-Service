import { Injectable } from '@nestjs/common';
import { Dealership, ServiceBay, Technician } from '@prisma/client';
import { PrismaService } from '../db/prisma.service';
import { NotFoundError, ReasonCode } from '../common/errors';

/**
 * Owns the physical capacity of a dealership: who can work and where.
 *
 * Deliberately free of scheduling logic — it answers "which technicians and
 * bays *could* serve this request" (skill, active flag, dealership), and the
 * Availability service answers "which of them are actually free". Keeping the
 * split means capacity rules and time rules stay independently testable.
 */
@Injectable()
export class ResourcesService {
  constructor(private readonly prisma: PrismaService) {}

  async getDealershipOrThrow(id: string): Promise<Dealership> {
    const dealership = await this.prisma.dealership.findUnique({ where: { id } });
    if (!dealership) {
      throw new NotFoundError(ReasonCode.DEALERSHIP_NOT_FOUND, `Dealership '${id}' not found`);
    }
    return dealership;
  }

  /** Active technicians at the dealership holding the required skill. */
  findQualifiedTechnicians(dealershipId: string, requiredSkill: string): Promise<Technician[]> {
    return this.prisma.technician.findMany({
      where: { dealershipId, active: true, skills: { has: requiredSkill } },
      orderBy: { id: 'asc' },
    });
  }

  /** Active bays at the dealership. Bays are interchangeable; only status matters. */
  findActiveBays(dealershipId: string): Promise<ServiceBay[]> {
    return this.prisma.serviceBay.findMany({
      where: { dealershipId, active: true },
      orderBy: { id: 'asc' },
    });
  }

  /**
   * Every dealership, for client-facing pickers.
   *
   * The three list methods below are read-only projections for the UI and are
   * deliberately kept apart from the `find*` methods above: those filter for
   * *bookability* (active, qualified) and feed the booking path, whereas these
   * describe the shop as it is. A schedule board has to render Bay 3 greyed out
   * as "under maintenance" — hiding inactive rows would make the missing column
   * look like a rendering bug.
   */
  listDealerships(): Promise<Dealership[]> {
    return this.prisma.dealership.findMany({ orderBy: { name: 'asc' } });
  }

  async listTechnicians(dealershipId: string): Promise<Technician[]> {
    await this.getDealershipOrThrow(dealershipId);
    return this.prisma.technician.findMany({
      where: { dealershipId },
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
    });
  }

  async listBays(dealershipId: string): Promise<ServiceBay[]> {
    await this.getDealershipOrThrow(dealershipId);
    return this.prisma.serviceBay.findMany({
      where: { dealershipId },
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
    });
  }
}
