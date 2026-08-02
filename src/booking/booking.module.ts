import { Module } from '@nestjs/common';
import { BookingController } from './booking.controller';
import { BookingService } from './booking.service';
import { LockService } from './locks';
import { AvailabilityModule } from '../availability/availability.module';
import { RedisModule } from '../redis/redis.module';

@Module({
  imports: [AvailabilityModule, RedisModule],
  controllers: [BookingController],
  providers: [BookingService, LockService],
  exports: [BookingService],
})
export class BookingModule {}
