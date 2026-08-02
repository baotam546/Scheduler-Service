import { Module } from '@nestjs/common';
import { AvailabilityController } from './availability.controller';
import { AvailabilityService } from './availability.service';
import { ResourcesModule } from '../resources/resources.module';
import { CatalogModule } from '../catalog/catalog.module';

@Module({
  imports: [ResourcesModule, CatalogModule],
  controllers: [AvailabilityController],
  providers: [AvailabilityService],
  exports: [AvailabilityService],
})
export class AvailabilityModule {}
