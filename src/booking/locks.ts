import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';

export interface Held {
  keys: string[];
  token: string;
}

/**
 * Release only if we still own the lock.
 *
 * Without the token comparison, a request whose lock had already expired would
 * delete a *different* request's lock on its way out, handing the resource to a
 * third party mid-transaction. The check and the delete must be atomic, hence Lua.
 */
const RELEASE_SCRIPT = `
for i, key in ipairs(KEYS) do
  if redis.call('get', key) == ARGV[1] then
    redis.call('del', key)
  end
end
return 1
`;

export const techLockKey = (technicianId: string) => `lock:tech:${technicianId}`;
export const bayLockKey = (bayId: string) => `lock:bay:${bayId}`;

/**
 * Short-lived distributed locks over the booking path.
 *
 * This is the *optimistic outer layer* only. It exists to keep concurrent
 * requests off the same resources cheaply, so the common case is one clean
 * insert rather than a storm of constraint violations and retries. It is
 * explicitly NOT the correctness mechanism: locks can expire mid-transaction,
 * Redis can be down, and `BOOKING_LOCKS_ENABLED=false` turns them off entirely.
 * In every one of those cases the PostgreSQL EXCLUDE constraint still makes
 * double-booking impossible — which the concurrency test proves by disabling
 * this class and asserting the outcome is unchanged.
 *
 * Locks are taken per resource rather than per (resource, window): two requests
 * for overlapping-but-different windows on one technician must contend, and a
 * window-scoped key would let them both through to the database.
 */
@Injectable()
export class LockService {
  private readonly logger = new Logger(LockService.name);
  private readonly ttlMs: number;
  private readonly enabled: boolean;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    config: ConfigService,
  ) {
    this.ttlMs = config.get<number>('LOCK_TTL_MS', 5000);
    this.enabled = config.get<boolean>('BOOKING_LOCKS_ENABLED', true);
    if (!this.enabled) {
      this.logger.warn(
        'booking locks are DISABLED — relying solely on the database exclusion constraint',
      );
    }
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * All-or-nothing acquisition. Keys are sorted so that two requests contending
   * for the same pair always take them in the same order — otherwise request A
   * holding the technician while request B holds the bay would deadlock both
   * until their TTLs expired.
   *
   * Returns null when the resources are busy; the caller moves to the next
   * candidate pair rather than waiting.
   */
  async acquire(keys: string[]): Promise<Held | null> {
    if (!this.enabled) {
      return { keys: [], token: 'locks-disabled' };
    }

    const ordered = [...keys].sort();
    const token = randomUUID();
    const acquired: string[] = [];

    try {
      for (const key of ordered) {
        const result = await this.redis.set(key, token, 'PX', this.ttlMs, 'NX');
        if (result !== 'OK') {
          await this.release({ keys: acquired, token });
          return null;
        }
        acquired.push(key);
      }
      return { keys: acquired, token };
    } catch (err) {
      // Redis is unreachable. Degrade to constraint-only: correctness is
      // unaffected, only contention efficiency is.
      this.logger.warn(
        `lock acquisition failed, proceeding without locks: ${(err as Error).message}`,
      );
      await this.release({ keys: acquired, token }).catch(() => undefined);
      return { keys: [], token: 'locks-unavailable' };
    }
  }

  async release(held: Held | null): Promise<void> {
    if (!held || held.keys.length === 0) return;
    try {
      await this.redis.eval(RELEASE_SCRIPT, held.keys.length, ...held.keys, held.token);
    } catch (err) {
      // The TTL will clear it; a failed release costs latency, not correctness.
      this.logger.warn(`lock release failed: ${(err as Error).message}`);
    }
  }
}
