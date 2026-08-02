import { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import { AvailabilityCache } from './availability.cache';
import { MetricsService } from '../metrics/metrics.service';
import { ReasonCode } from '../common/errors';

const WINDOW = {
  start: new Date('2025-02-03T15:00:00Z'),
  end: new Date('2025-02-03T15:30:00Z'),
};

const PAYLOAD = {
  candidates: [
    { technicianId: 't_1', technicianName: 'T', bayId: 'b_1', bayName: 'B', score: 0 },
  ],
  unavailableReason: null,
};

function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }),
    incr: jest.fn(async (key: string) => {
      const next = Number(store.get(key) ?? '0') + 1;
      store.set(key, String(next));
      return next;
    }),
  };
}

function makeCache(redis: ReturnType<typeof fakeRedis>, enabled = true) {
  const config = {
    get: (key: string, fallback: unknown) =>
      ({ AVAILABILITY_CACHE_ENABLED: enabled, AVAILABILITY_CACHE_TTL_MS: 3000 })[key] ?? fallback,
  } as unknown as ConfigService;
  return new AvailabilityCache(redis as unknown as Redis, new MetricsService(), config);
}

describe('AvailabilityCache', () => {
  let redis: ReturnType<typeof fakeRedis>;
  let cache: AvailabilityCache;

  beforeEach(() => {
    redis = fakeRedis();
    cache = makeCache(redis);
  });

  it('misses on an empty cache', async () => {
    await expect(cache.get('d_1', 'st_oil', WINDOW)).resolves.toBeNull();
  });

  it('returns what it stored', async () => {
    await cache.set('d_1', 'st_oil', WINDOW, PAYLOAD);
    await expect(cache.get('d_1', 'st_oil', WINDOW)).resolves.toEqual(PAYLOAD);
  });

  it('separates entries by dealership, service type and start time', async () => {
    await cache.set('d_1', 'st_oil', WINDOW, PAYLOAD);

    await expect(cache.get('d_2', 'st_oil', WINDOW)).resolves.toBeNull();
    await expect(cache.get('d_1', 'st_brakes', WINDOW)).resolves.toBeNull();
    await expect(
      cache.get('d_1', 'st_oil', {
        start: new Date('2025-02-03T16:00:00Z'),
        end: new Date('2025-02-03T16:30:00Z'),
      }),
    ).resolves.toBeNull();
  });

  describe('invalidation', () => {
    it('orphans every entry for the dealership in one command', async () => {
      await cache.set('d_1', 'st_oil', WINDOW, PAYLOAD);
      await cache.set('d_1', 'st_brakes', WINDOW, PAYLOAD);

      await cache.invalidate('d_1');

      expect(redis.incr).toHaveBeenCalledTimes(1);
      await expect(cache.get('d_1', 'st_oil', WINDOW)).resolves.toBeNull();
      await expect(cache.get('d_1', 'st_brakes', WINDOW)).resolves.toBeNull();
    });

    it('leaves other dealerships untouched', async () => {
      await cache.set('d_1', 'st_oil', WINDOW, PAYLOAD);
      await cache.set('d_2', 'st_oil', WINDOW, PAYLOAD);

      await cache.invalidate('d_1');

      await expect(cache.get('d_2', 'st_oil', WINDOW)).resolves.toEqual(PAYLOAD);
    });

    it('lets a fresh value be cached again afterwards', async () => {
      await cache.set('d_1', 'st_oil', WINDOW, PAYLOAD);
      await cache.invalidate('d_1');

      const fresh = { candidates: [], unavailableReason: ReasonCode.NO_BAY_AVAILABLE };
      await cache.set('d_1', 'st_oil', WINDOW, fresh);

      await expect(cache.get('d_1', 'st_oil', WINDOW)).resolves.toEqual(fresh);
    });
  });

  describe('when redis is unreachable', () => {
    beforeEach(() => {
      redis.get.mockRejectedValue(new Error('ECONNREFUSED'));
      redis.set.mockRejectedValue(new Error('ECONNREFUSED'));
      redis.incr.mockRejectedValue(new Error('ECONNREFUSED'));
    });

    it('reads fail open as a miss rather than an error', async () => {
      await expect(cache.get('d_1', 'st_oil', WINDOW)).resolves.toBeNull();
    });

    it('writes and invalidations swallow the failure', async () => {
      await expect(cache.set('d_1', 'st_oil', WINDOW, PAYLOAD)).resolves.toBeUndefined();
      await expect(cache.invalidate('d_1')).resolves.toBeUndefined();
    });
  });

  describe('when disabled', () => {
    beforeEach(() => {
      cache = makeCache(redis, false);
    });

    it('never reads or writes redis', async () => {
      await cache.set('d_1', 'st_oil', WINDOW, PAYLOAD);
      await expect(cache.get('d_1', 'st_oil', WINDOW)).resolves.toBeNull();
      await cache.invalidate('d_1');

      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
      expect(redis.incr).not.toHaveBeenCalled();
    });
  });
});
