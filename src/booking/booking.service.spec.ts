import { BookingService } from './booking.service';
import { PrismaService, BAY_OVERLAP_CONSTRAINT, EXCLUSION_VIOLATION } from '../db/prisma.service';
import { AvailabilityService } from '../availability/availability.service';
import { LockService } from './locks';
import { AvailabilityCache } from '../availability/availability.cache';
import { MetricsService } from '../metrics/metrics.service';
import { ReasonCode } from '../common/errors';

const WINDOW = {
  start: new Date('2025-02-03T15:00:00Z'),
  end: new Date('2025-02-03T15:30:00Z'),
};

const CUSTOMER = { id: 'c_1', name: 'Maria' };
const VEHICLE = { id: 'v_1', customerId: 'c_1' };

const pair = (technicianId: string, bayId: string) => ({
  technicianId,
  technicianName: technicianId,
  bayId,
  bayName: bayId,
  score: 0,
});

const REQUEST = {
  customerId: 'c_1',
  vehicleId: 'v_1',
  dealershipId: 'd_1',
  serviceTypeId: 'st_oil',
  desiredStart: WINDOW.start,
};

function exclusionViolation() {
  return Object.assign(new Error('conflicting key value violates exclusion constraint'), {
    code: EXCLUSION_VIOLATION,
    constraint: BAY_OVERLAP_CONSTRAINT,
  });
}

function setup(options: {
  candidates?: ReturnType<typeof pair>[];
  unavailableReason?: ReasonCode | null;
  customer?: unknown;
  vehicle?: unknown;
  /** Fails the Nth transaction attempt (0-indexed) with the given error. */
  txBehaviour?: (attempt: number) => unknown;
  locksReturn?: (keys: string[]) => unknown;
  existingByKey?: unknown;
} = {}) {
  let attempt = 0;
  const created: Record<string, unknown>[] = [];

  const tx = {
    appointment: {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return { ...data, createdAt: new Date(), cancelledAt: null };
      }),
    },
  };

  const prisma = {
    customer: {
      findUnique: jest.fn().mockResolvedValue(
        'customer' in options ? options.customer : CUSTOMER,
      ),
    },
    vehicle: {
      findUnique: jest.fn().mockResolvedValue('vehicle' in options ? options.vehicle : VEHICLE),
    },
    appointment: {
      findFirst: jest.fn().mockResolvedValue(options.existingByKey ?? null),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
    },
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
      const current = attempt++;
      const failure = options.txBehaviour?.(current);
      if (failure) throw failure;
      return fn(tx);
    }),
  } as unknown as PrismaService;

  const availability = {
    find: jest.fn().mockResolvedValue({
      dealership: { id: 'd_1' },
      serviceType: { id: 'st_oil', durationMinutes: 30 },
      window: WINDOW,
      candidates: options.candidates ?? [pair('t_1', 'b_1')],
      unavailableReason: options.unavailableReason ?? null,
    }),
  } as unknown as AvailabilityService;

  const released: unknown[] = [];
  const locks = {
    isEnabled: true,
    acquire: jest.fn(async (keys: string[]) =>
      options.locksReturn ? options.locksReturn(keys) : { keys, token: 'tok' },
    ),
    release: jest.fn(async (held: unknown) => {
      released.push(held);
    }),
  } as unknown as LockService;

  const cache = {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
    invalidate: jest.fn().mockResolvedValue(undefined),
  } as unknown as AvailabilityCache;

  return {
    service: new BookingService(prisma, availability, locks, cache, new MetricsService()),
    cache: cache as unknown as { invalidate: jest.Mock },
    prisma: prisma as unknown as {
      $transaction: jest.Mock;
      appointment: { findFirst: jest.Mock; findUnique: jest.Mock; update: jest.Mock };
    },
    tx,
    locks: locks as unknown as { acquire: jest.Mock; release: jest.Mock },
    created,
    released,
  };
}

describe('BookingService.book', () => {
  it('confirms an appointment linking customer, vehicle, technician and bay', async () => {
    const { service, created } = setup();

    const outcome = await service.book(REQUEST);

    expect(outcome.replayed).toBe(false);
    expect(created[0]).toMatchObject({
      customerId: 'c_1',
      vehicleId: 'v_1',
      dealershipId: 'd_1',
      serviceTypeId: 'st_oil',
      technicianId: 't_1',
      bayId: 'b_1',
      status: 'CONFIRMED',
      startAt: WINDOW.start,
      endAt: WINDOW.end,
    });
  });

  it('invalidates the availability cache so the slot stops being advertised', async () => {
    const { service, cache } = setup();

    await service.book(REQUEST);

    expect(cache.invalidate).toHaveBeenCalledWith('d_1');
  });

  it('never writes the `during` range itself — the database generates it', async () => {
    const { service, created } = setup();
    await service.book(REQUEST);
    expect(created[0]).not.toHaveProperty('during');
  });

  it('takes locks on the chosen technician and bay, and always releases them', async () => {
    const { service, locks } = setup();

    await service.book(REQUEST);

    expect(locks.acquire).toHaveBeenCalledWith(['lock:tech:t_1', 'lock:bay:b_1']);
    expect(locks.release).toHaveBeenCalledTimes(1);
  });

  it('releases locks even when the insert fails outright', async () => {
    const { service, locks } = setup({
      txBehaviour: () => new Error('database exploded'),
    });

    await expect(service.book(REQUEST)).rejects.toThrow('database exploded');
    expect(locks.release).toHaveBeenCalledTimes(1);
  });

  describe('losing a race', () => {
    it('falls through to the next candidate on an exclusion violation', async () => {
      const { service, created } = setup({
        candidates: [pair('t_1', 'b_1'), pair('t_2', 'b_2')],
        txBehaviour: (n) => (n === 0 ? exclusionViolation() : undefined),
      });

      const outcome = await service.book(REQUEST);

      expect(outcome.appointment.technicianId).toBe('t_2');
      expect(outcome.contendedAttempts).toBe(1);
      expect(created).toHaveLength(1);
    });

    it('skips a candidate whose lock is already held', async () => {
      const { service } = setup({
        candidates: [pair('t_1', 'b_1'), pair('t_2', 'b_2')],
        locksReturn: (keys) => (keys.includes('lock:tech:t_1') ? null : { keys, token: 'tok' }),
      });

      const outcome = await service.book(REQUEST);

      expect(outcome.appointment.technicianId).toBe('t_2');
      expect(outcome.contendedAttempts).toBe(1);
    });

    it('falls through when the in-transaction re-check finds the pair taken', async () => {
      // The re-check fires for the first candidate only; the second is clear.
      const { service, tx } = setup({ candidates: [pair('t_1', 'b_1'), pair('t_2', 'b_2')] });
      tx.appointment.count.mockResolvedValueOnce(1).mockResolvedValue(0);

      const outcome = await service.book(REQUEST);

      // A re-check hit must not abandon the remaining bookable candidates.
      expect(outcome.appointment.technicianId).toBe('t_2');
      expect(outcome.contendedAttempts).toBe(1);
    });

    it('409s with SLOT_TAKEN once every candidate has been lost', async () => {
      const { service } = setup({
        candidates: [pair('t_1', 'b_1'), pair('t_2', 'b_2')],
        txBehaviour: () => exclusionViolation(),
      });

      await expect(service.book(REQUEST)).rejects.toMatchObject({
        reason: ReasonCode.SLOT_TAKEN,
      });
    });

    it('does not swallow unrelated database errors', async () => {
      const { service } = setup({
        candidates: [pair('t_1', 'b_1'), pair('t_2', 'b_2')],
        txBehaviour: () => new Error('connection terminated'),
      });

      await expect(service.book(REQUEST)).rejects.toThrow('connection terminated');
    });
  });

  describe('reference validation', () => {
    it('404s on an unknown customer', async () => {
      const { service } = setup({ customer: null });
      await expect(service.book(REQUEST)).rejects.toMatchObject({
        reason: ReasonCode.CUSTOMER_NOT_FOUND,
      });
    });

    it('404s on an unknown vehicle', async () => {
      const { service } = setup({ vehicle: null });
      await expect(service.book(REQUEST)).rejects.toMatchObject({
        reason: ReasonCode.VEHICLE_NOT_FOUND,
      });
    });

    it('422s when the vehicle belongs to a different customer', async () => {
      const { service } = setup({ vehicle: { id: 'v_1', customerId: 'c_someone_else' } });
      await expect(service.book(REQUEST)).rejects.toMatchObject({
        reason: ReasonCode.VEHICLE_NOT_OWNED_BY_CUSTOMER,
      });
    });

    it('validates references before searching for availability', async () => {
      const { service, prisma } = setup({ customer: null });
      await expect(service.book(REQUEST)).rejects.toBeDefined();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('no availability', () => {
    it('409s with NO_TECHNICIAN_AVAILABLE', async () => {
      const { service } = setup({
        candidates: [],
        unavailableReason: ReasonCode.NO_TECHNICIAN_AVAILABLE,
      });
      await expect(service.book(REQUEST)).rejects.toMatchObject({
        reason: ReasonCode.NO_TECHNICIAN_AVAILABLE,
      });
    });

    it('409s with NO_BAY_AVAILABLE', async () => {
      const { service } = setup({
        candidates: [],
        unavailableReason: ReasonCode.NO_BAY_AVAILABLE,
      });
      await expect(service.book(REQUEST)).rejects.toMatchObject({
        reason: ReasonCode.NO_BAY_AVAILABLE,
      });
    });
  });

  describe('idempotency', () => {
    it('replays the original appointment instead of booking twice', async () => {
      const existing = {
        id: 'a_original',
        startAt: WINDOW.start,
        endAt: WINDOW.end,
        technicianId: 't_1',
        bayId: 'b_1',
      };
      const { service, prisma } = setup({ existingByKey: existing });

      const outcome = await service.book({ ...REQUEST, idempotencyKey: 'key-1' });

      expect(outcome.replayed).toBe(true);
      expect(outcome.appointment.id).toBe('a_original');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('stores the key on a fresh booking', async () => {
      const { service, created } = setup();
      await service.book({ ...REQUEST, idempotencyKey: 'key-1' });
      expect(created[0].idempotencyKey).toBe('key-1');
    });

    it('stores null when no key was supplied', async () => {
      const { service, created } = setup();
      await service.book(REQUEST);
      expect(created[0].idempotencyKey).toBeNull();
    });

    it('returns the winner when two retries race on the same key', async () => {
      const duplicate = Object.assign(new Error('duplicate key'), { code: '23505' });
      const { service, prisma } = setup({ txBehaviour: () => duplicate });
      // First lookup misses (both requests raced), the post-failure lookup finds
      // the row the winner inserted.
      prisma.appointment.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'a_winner', startAt: WINDOW.start, endAt: WINDOW.end });

      const outcome = await service.book({ ...REQUEST, idempotencyKey: 'key-1' });

      expect(outcome.replayed).toBe(true);
      expect(outcome.appointment.id).toBe('a_winner');
    });
  });
});

describe('BookingService.cancel', () => {
  it('404s on an unknown appointment', async () => {
    const { service } = setup();
    await expect(service.cancel('a_missing')).rejects.toMatchObject({
      reason: ReasonCode.APPOINTMENT_NOT_FOUND,
    });
  });

  it('flips the status so the exclusion constraint releases the slot', async () => {
    const { service, prisma } = setup();
    prisma.appointment.findUnique.mockResolvedValue({ id: 'a_1', status: 'CONFIRMED' });
    prisma.appointment.update.mockResolvedValue({
      id: 'a_1',
      status: 'CANCELLED',
      technicianId: 't_1',
      bayId: 'b_1',
      cancelledAt: new Date(),
    });

    const result = await service.cancel('a_1');

    expect(result.status).toBe('CANCELLED');
    expect(prisma.appointment.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELLED' }) }),
    );
  });

  it('is idempotent for an already-cancelled appointment', async () => {
    const { service, prisma } = setup();
    prisma.appointment.findUnique.mockResolvedValue({ id: 'a_1', status: 'CANCELLED' });

    const result = await service.cancel('a_1');

    expect(result.status).toBe('CANCELLED');
    expect(prisma.appointment.update).not.toHaveBeenCalled();
  });
});
