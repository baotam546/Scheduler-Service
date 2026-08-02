import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';
import { MetricsService } from '../metrics/metrics.service';
import { CandidatePair } from './ranking';
import { TimeWindow } from './window';
import { ReasonCode } from '../common/errors';

export interface CachedAvailability {
  candidates: CandidatePair[];
  unavailableReason: ReasonCode | null;
}

/**
 * Short-lived cache for the read-heavy availability path.
 *
 * Safety argument, since caching a concurrency-sensitive read looks alarming:
 * this cache can only ever make the *candidate list* stale, and a stale
 * candidate is re-validated twice before it becomes an appointment — once by
 * the in-transaction re-check and once by the EXCLUDE constraint. The worst
 * case is therefore a booking that falls through to its next candidate, never a
 * double-booking. Correctness does not depend on this being fresh.
 *
 * Invalidation is by version counter rather than key deletion: every booking or
 * cancellation bumps `avail:ver:{dealership}`, which changes the key prefix and
 * orphans every cached entry for that dealership in one O(1) command. Deleting
 * by pattern would need a SCAN across the keyspace on every write.
 */
@Injectable()
export class AvailabilityCache {
  private readonly logger = new Logger(AvailabilityCache.name);
  private readonly ttlMs: number;
  private readonly enabled: boolean;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly metrics: MetricsService,
    config: ConfigService,
  ) {
    this.ttlMs = config.get<number>('AVAILABILITY_CACHE_TTL_MS', 3000);
    this.enabled = config.get<boolean>('AVAILABILITY_CACHE_ENABLED', true);
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  async get(
    dealershipId: string,
    serviceTypeId: string,
    window: TimeWindow,
  ): Promise<CachedAvailability | null> {
    if (!this.enabled) return null;

    try {
      const key = await this.buildKey(dealershipId, serviceTypeId, window);
      const raw = await this.redis.get(key);
      if (!raw) {
        this.metrics.cacheEvents.inc({ event: 'miss' });
        return null;
      }
      this.metrics.cacheEvents.inc({ event: 'hit' });
      return JSON.parse(raw) as CachedAvailability;
    } catch (err) {
      // Fail open: a sick cache must not take availability down with it.
      this.metrics.cacheEvents.inc({ event: 'error' });
      this.logger.warn(`availability cache read failed: ${(err as Error).message}`);
      return null;
    }
  }

  async set(
    dealershipId: string,
    serviceTypeId: string,
    window: TimeWindow,
    value: CachedAvailability,
  ): Promise<void> {
    if (!this.enabled) return;

    try {
      const key = await this.buildKey(dealershipId, serviceTypeId, window);
      await this.redis.set(key, JSON.stringify(value), 'PX', this.ttlMs);
    } catch (err) {
      this.metrics.cacheEvents.inc({ event: 'error' });
      this.logger.warn(`availability cache write failed: ${(err as Error).message}`);
    }
  }

  /** Called after every confirmation and cancellation. */
  async invalidate(dealershipId: string): Promise<void> {
    if (!this.enabled) return;

    try {
      await this.redis.incr(this.versionKey(dealershipId));
      this.metrics.cacheEvents.inc({ event: 'invalidate' });
    } catch (err) {
      // The TTL still bounds staleness to a few seconds.
      this.metrics.cacheEvents.inc({ event: 'error' });
      this.logger.warn(`availability cache invalidation failed: ${(err as Error).message}`);
    }
  }

  private versionKey(dealershipId: string): string {
    return `avail:ver:${dealershipId}`;
  }

  private async buildKey(
    dealershipId: string,
    serviceTypeId: string,
    window: TimeWindow,
  ): Promise<string> {
    const version = (await this.redis.get(this.versionKey(dealershipId))) ?? '0';
    return `avail:${dealershipId}:${version}:${serviceTypeId}:${window.start.toISOString()}`;
  }
}
