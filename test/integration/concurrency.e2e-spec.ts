import {
  TestHarness,
  createHarness,
  post,
  resetAndSeed,
  southgateOilChange,
} from '../helpers';

/**
 * The headline test.
 *
 * Southgate is seeded with exactly one qualified technician and one bay, so at
 * most one of these requests can legitimately succeed. Anything other than
 * "exactly one 201 and exactly one confirmed row" is a double-booking.
 *
 * The second suite disables the Redis lock layer entirely. If the assertions
 * still hold with locks off, the guarantee provably comes from the PostgreSQL
 * EXCLUDE constraint rather than from application-level coordination — which is
 * the claim the whole design rests on.
 */
const PARALLEL_REQUESTS = 50;

async function fireConcurrentBookings(harness: TestHarness, count: number) {
  // Build every request first, then release them together: constructing the
  // promises inside the loop is what makes them overlap. Awaiting inside the
  // loop would serialise the run and the test would pass without ever creating
  // contention.
  const inFlight = Array.from({ length: count }, () =>
    post(harness.baseUrl, '/appointments', southgateOilChange()),
  );
  return Promise.all(inFlight);
}

function summarise(results: { status: number; body: Record<string, unknown> }[]) {
  const byStatus = new Map<number, number>();
  const byReason = new Map<string, number>();

  for (const result of results) {
    byStatus.set(result.status, (byStatus.get(result.status) ?? 0) + 1);
    const reason = result.body.reason as string | undefined;
    if (reason) byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
  }

  return { byStatus, byReason };
}

describe.each([
  ['with Redis locks enabled', 'true'],
  ['with Redis locks DISABLED (database constraint alone)', 'false'],
])('%s', (_label, locksEnabled) => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await createHarness({ BOOKING_LOCKS_ENABLED: locksEnabled });
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await resetAndSeed(harness);
  });

  it(`grants the slot to exactly one of ${PARALLEL_REQUESTS} identical requests`, async () => {
    const results = await fireConcurrentBookings(harness, PARALLEL_REQUESTS);
    const { byStatus } = summarise(results);

    expect(byStatus.get(201)).toBe(1);
    expect(byStatus.get(409)).toBe(PARALLEL_REQUESTS - 1);
    // No request may fail for any other reason — a 500 here would mean a race
    // escaped as an unhandled error instead of a clean rejection.
    expect([...byStatus.keys()].sort()).toEqual([201, 409]);
  });

  it('leaves exactly one confirmed row in the database', async () => {
    await fireConcurrentBookings(harness, PARALLEL_REQUESTS);

    const confirmed = await harness.prisma.appointment.findMany({
      where: { status: 'CONFIRMED' },
    });

    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]).toMatchObject({ technicianId: 't_dana', bayId: 'b_south_1' });
  });

  it('rejects every loser with a machine-readable reason', async () => {
    const results = await fireConcurrentBookings(harness, PARALLEL_REQUESTS);
    const { byReason } = summarise(results);

    const total = [...byReason.values()].reduce((a, b) => a + b, 0);
    expect(total).toBe(PARALLEL_REQUESTS - 1);
    // Losing a race and arriving after the shop filled up are both legitimate;
    // an empty or unrecognised reason is not.
    for (const reason of byReason.keys()) {
      expect(['SLOT_TAKEN', 'NO_TECHNICIAN_AVAILABLE', 'NO_BAY_AVAILABLE']).toContain(reason);
    }
  });

  it('never lets two confirmed appointments overlap on the same resource', async () => {
    await fireConcurrentBookings(harness, PARALLEL_REQUESTS);

    // Ask the database directly: is there any pair of confirmed appointments
    // sharing a technician or bay with overlapping ranges?
    const overlaps = await harness.prisma.$queryRawUnsafe<{ count: bigint }[]>(`
      SELECT count(*)::bigint AS count
      FROM appointment a
      JOIN appointment b
        ON a.id < b.id
       AND a.status = 'CONFIRMED'
       AND b.status = 'CONFIRMED'
       AND a.during && b.during
       AND (a.technician_id = b.technician_id OR a.bay_id = b.bay_id)
    `);

    expect(Number(overlaps[0].count)).toBe(0);
  });
});

/**
 * The application-level test above cannot, on its own, tell you *which* layer
 * produced the guarantee — with locks disabled, the in-transaction re-check
 * still catches most races. But that re-check is racy by construction: under
 * READ COMMITTED, two transactions can both count zero conflicts and both
 * proceed. It reduces contention; it cannot promise anything.
 *
 * So this suite goes underneath the application and fires concurrent raw
 * INSERTs straight at the database, then repeats the run with the constraints
 * dropped. The second case is a negative control: it demonstrates that these
 * assertions would actually fail if someone removed the constraints, rather
 * than passing for some incidental reason.
 */
describe('the database constraint in isolation', () => {
  const CONCURRENT_INSERTS = 20;
  let harness: TestHarness;

  const insertConcurrently = async (label: string): Promise<number> => {
    const attempts = Array.from({ length: CONCURRENT_INSERTS }, (_, i) =>
      harness.prisma
        .$executeRawUnsafe(
          `INSERT INTO appointment (id, customer_id, vehicle_id, dealership_id, service_type_id,
             technician_id, bay_id, start_at, end_at, status)
           VALUES ($1,'c_maria','v_maria_civic','d_southgate','st_oil_south','t_dana','b_south_1',
             '2025-02-03T16:00:00Z'::timestamptz, '2025-02-03T16:30:00Z'::timestamptz, 'CONFIRMED')`,
          `${label}_${i}`,
        )
        .then(() => true)
        .catch(() => false),
    );
    return (await Promise.all(attempts)).filter(Boolean).length;
  };

  const addConstraints = async () => {
    await harness.prisma.$executeRawUnsafe(
      `ALTER TABLE appointment ADD CONSTRAINT no_bay_overlap
         EXCLUDE USING gist (bay_id WITH =, during WITH &&) WHERE (status = 'CONFIRMED')`,
    );
    await harness.prisma.$executeRawUnsafe(
      `ALTER TABLE appointment ADD CONSTRAINT no_tech_overlap
         EXCLUDE USING gist (technician_id WITH =, during WITH &&) WHERE (status = 'CONFIRMED')`,
    );
  };

  beforeAll(async () => {
    harness = await createHarness();
    await resetAndSeed(harness);
  });

  afterAll(async () => {
    await harness.close();
  });

  it(`accepts exactly one of ${CONCURRENT_INSERTS} concurrent overlapping inserts`, async () => {
    await harness.prisma.appointment.deleteMany();

    expect(await insertConcurrently('guarded')).toBe(1);
  });

  it('negative control: without the constraints every insert succeeds', async () => {
    await harness.prisma.appointment.deleteMany();
    await harness.prisma.$executeRawUnsafe(`ALTER TABLE appointment DROP CONSTRAINT no_bay_overlap`);
    await harness.prisma.$executeRawUnsafe(
      `ALTER TABLE appointment DROP CONSTRAINT no_tech_overlap`,
    );

    const survived = await insertConcurrently('unguarded');

    // Restore before asserting, so a failure here cannot leave the schema
    // broken for the tests that follow.
    await harness.prisma.appointment.deleteMany();
    await addConstraints();

    expect(survived).toBe(CONCURRENT_INSERTS);
  });
});

describe('sequential re-booking after cancellation under load', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await resetAndSeed(harness);
  });

  it('re-opens the slot to exactly one of a second wave of requests', async () => {
    const first = await fireConcurrentBookings(harness, 10);
    const winner = first.find((r) => r.status === 201)!;

    await fetch(`${harness.baseUrl}/appointments/${winner.body.appointmentId}`, {
      method: 'DELETE',
    });

    const second = await fireConcurrentBookings(harness, 10);
    const { byStatus } = summarise(second);

    expect(byStatus.get(201)).toBe(1);
    expect(await harness.prisma.appointment.count({ where: { status: 'CONFIRMED' } })).toBe(1);
    expect(await harness.prisma.appointment.count({ where: { status: 'CANCELLED' } })).toBe(1);
  });
});
