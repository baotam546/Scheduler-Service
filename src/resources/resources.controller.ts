import { Controller, Get, Param } from '@nestjs/common';
import { ResourcesService } from './resources.service';

/**
 * Read-only directory of dealerships and their capacity.
 *
 * Shares the `/dealerships` prefix with CatalogController: the catalog answers
 * "what does this shop sell", this answers "what does this shop have". They stay
 * separate controllers because they sit on different sides of the read/write
 * split — the catalog feeds duration into the booking transaction, while nothing
 * here is ever consulted during a booking.
 */
@Controller('dealerships')
export class ResourcesController {
  constructor(private readonly resources: ResourcesService) {}

  @Get()
  async list() {
    const dealerships = await this.resources.listDealerships();
    return {
      dealerships: dealerships.map((d) => ({
        id: d.id,
        name: d.name,
        timezone: d.timezone,
        openTime: d.openTime,
        closeTime: d.closeTime,
      })),
    };
  }

  @Get(':dealershipId/technicians')
  async technicians(@Param('dealershipId') dealershipId: string) {
    const technicians = await this.resources.listTechnicians(dealershipId);
    return {
      dealershipId,
      technicians: technicians.map((t) => ({
        id: t.id,
        name: t.name,
        skills: t.skills,
        active: t.active,
      })),
    };
  }

  @Get(':dealershipId/bays')
  async bays(@Param('dealershipId') dealershipId: string) {
    const bays = await this.resources.listBays(dealershipId);
    return {
      dealershipId,
      bays: bays.map((b) => ({ id: b.id, name: b.name, active: b.active })),
    };
  }
}
