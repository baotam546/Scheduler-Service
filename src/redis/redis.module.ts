import { Global, Module, OnApplicationShutdown, Inject, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

export const REDIS_CLIENT = Symbol('REDIS_CLIENT');

@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const client = new Redis(config.getOrThrow<string>('REDIS_URL'), {
          // Booking must not hang on a sick Redis: locks are an optimisation,
          // and the database constraint is what actually guarantees correctness.
          // Failing fast lets the booking path degrade to constraint-only mode.
          maxRetriesPerRequest: 1,
          connectTimeout: 2000,
          enableOfflineQueue: false,
          lazyConnect: false,
        });

        const logger = new Logger('RedisClient');
        client.on('error', (err: Error) => logger.warn(`redis unavailable: ${err.message}`));
        client.on('connect', () => logger.log('connected to redis'));

        return client;
      },
    },
  ],
  exports: [REDIS_CLIENT],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS_CLIENT) private readonly client: Redis) {}

  async onApplicationShutdown(): Promise<void> {
    await this.client.quit().catch(() => undefined);
  }
}
