import { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import { LockService, bayLockKey, techLockKey } from './locks';

function makeConfig(overrides: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    LOCK_TTL_MS: 5000,
    BOOKING_LOCKS_ENABLED: true,
    ...overrides,
  };
  return {
    get: (key: string, fallback: unknown) => values[key] ?? fallback,
  } as unknown as ConfigService;
}

/** In-memory stand-in for Redis SET NX PX / EVAL semantics. */
function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    set: jest.fn(async (key: string, value: string, _px: string, _ttl: number, _nx: string) => {
      if (store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    eval: jest.fn(async (_script: string, count: number, ...args: unknown[]) => {
      const keys = args.slice(0, count) as string[];
      const token = args[count] as string;
      for (const key of keys) {
        if (store.get(key) === token) store.delete(key);
      }
      return 1;
    }),
  };
}

describe('lock keys', () => {
  it('namespaces technicians and bays separately', () => {
    expect(techLockKey('t_1')).toBe('lock:tech:t_1');
    expect(bayLockKey('t_1')).toBe('lock:bay:t_1');
    expect(techLockKey('x')).not.toBe(bayLockKey('x'));
  });
});

describe('LockService', () => {
  let redis: ReturnType<typeof fakeRedis>;
  let service: LockService;

  beforeEach(() => {
    redis = fakeRedis();
    service = new LockService(redis as unknown as Redis, makeConfig());
  });

  it('acquires both keys and holds them', async () => {
    const held = await service.acquire([techLockKey('t_1'), bayLockKey('b_1')]);

    expect(held).not.toBeNull();
    expect(held!.keys).toEqual(['lock:bay:b_1', 'lock:tech:t_1']);
    expect(redis.store.size).toBe(2);
  });

  it('always takes keys in sorted order so contending requests cannot deadlock', async () => {
    await service.acquire([techLockKey('t_1'), bayLockKey('b_1')]);
    const order = redis.set.mock.calls.map((c) => c[0]);
    expect(order).toEqual([...order].sort());
  });

  it('returns null when a key is already held', async () => {
    await service.acquire([techLockKey('t_1'), bayLockKey('b_1')]);

    const second = await service.acquire([techLockKey('t_1'), bayLockKey('b_2')]);

    expect(second).toBeNull();
  });

  it('releases already-acquired keys when a later key is contended', async () => {
    // Someone else holds the bay.
    redis.store.set(bayLockKey('b_1'), 'other-token');

    const held = await service.acquire([techLockKey('t_1'), bayLockKey('b_1')]);

    expect(held).toBeNull();
    // The technician key must not be left stranded until its TTL expires.
    expect(redis.store.has(techLockKey('t_1'))).toBe(false);
    expect(redis.store.get(bayLockKey('b_1'))).toBe('other-token');
  });

  it('releases only its own keys', async () => {
    const held = await service.acquire([techLockKey('t_1')]);
    await service.release(held);

    expect(redis.store.size).toBe(0);
  });

  it('does not release a key that has been re-acquired by someone else', async () => {
    const held = await service.acquire([techLockKey('t_1')]);
    // Simulate the lock expiring and another request taking it.
    redis.store.set(techLockKey('t_1'), 'someone-elses-token');

    await service.release(held);

    expect(redis.store.get(techLockKey('t_1'))).toBe('someone-elses-token');
  });

  it('allows re-acquisition after release', async () => {
    const first = await service.acquire([techLockKey('t_1')]);
    await service.release(first);

    await expect(service.acquire([techLockKey('t_1')])).resolves.not.toBeNull();
  });

  describe('when locks are disabled', () => {
    beforeEach(() => {
      service = new LockService(
        redis as unknown as Redis,
        makeConfig({ BOOKING_LOCKS_ENABLED: false }),
      );
    });

    it('reports itself disabled and never touches redis', async () => {
      expect(service.isEnabled).toBe(false);

      const held = await service.acquire([techLockKey('t_1'), bayLockKey('b_1')]);

      // Booking must proceed — the database constraint is the real guard.
      expect(held).not.toBeNull();
      expect(redis.set).not.toHaveBeenCalled();
    });

    it('grants the same resource to concurrent callers', async () => {
      const a = await service.acquire([techLockKey('t_1')]);
      const b = await service.acquire([techLockKey('t_1')]);

      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
    });
  });

  describe('when redis is unreachable', () => {
    beforeEach(() => {
      redis.set.mockRejectedValue(new Error('ECONNREFUSED'));
      service = new LockService(redis as unknown as Redis, makeConfig());
    });

    it('degrades to constraint-only rather than failing the booking', async () => {
      const held = await service.acquire([techLockKey('t_1')]);

      expect(held).not.toBeNull();
      expect(held!.keys).toEqual([]);
    });
  });

  it('survives a failing release', async () => {
    const held = await service.acquire([techLockKey('t_1')]);
    redis.eval.mockRejectedValue(new Error('connection lost'));

    await expect(service.release(held)).resolves.toBeUndefined();
  });
});
