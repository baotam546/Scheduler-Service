import { Module } from '@nestjs/common';
import { BookingController } from './booking.controller';
import { BookingService } from './booking.service';
import { LockService } from './locks';
import { AvailabilityModule } from '../availability/availability.module';
import { RedisModule } from '../redis/redis.module';
import { ResourcesModule } from '../resources/resources.module';

@Module({
  // ResourcesModule for the dealership timezone the `date` list filter resolves against.
  imports: [AvailabilityModule, RedisModule, ResourcesModule],
  controllers: [BookingController],
  providers: [BookingService, LockService],
  exports: [BookingService],
})
export class BookingModule {}
