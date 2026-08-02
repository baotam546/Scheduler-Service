import { Module } from '@nestjs/common';
import { AvailabilityController } from './availability.controller';
import { AvailabilityService } from './availability.service';
import { AvailabilityCache } from './availability.cache';
import { ResourcesModule } from '../resources/resources.module';
import { CatalogModule } from '../catalog/catalog.module';
import { RedisModule } from '../redis/redis.module';

@Module({
  imports: [ResourcesModule, CatalogModule, RedisModule],
  controllers: [AvailabilityController],
  providers: [AvailabilityService, AvailabilityCache],
  exports: [AvailabilityService, AvailabilityCache],
})
export class AvailabilityModule {}
