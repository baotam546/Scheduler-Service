import { Controller, Get, Param } from '@nestjs/common';
import { CatalogService } from './catalog.service';

@Controller('dealerships')
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get(':dealershipId/service-types')
  async list(@Param('dealershipId') dealershipId: string) {
    const serviceTypes = await this.catalog.listServiceTypes(dealershipId);
    return {
      dealershipId,
      serviceTypes: serviceTypes.map((s) => ({
        id: s.id,
        name: s.name,
        durationMinutes: s.durationMinutes,
        requiredSkill: s.requiredSkill,
      })),
    };
  }
}
