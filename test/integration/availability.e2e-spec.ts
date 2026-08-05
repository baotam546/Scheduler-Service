import {
  NINE_AM_CST,
  TEN_AM_CST,
  TestHarness,
  createHarness,
  get,
  northsideOilChange,
  post,
  resetAndSeed,
} from '../helpers';

interface AvailabilityResponse {
  available: boolean;
  reason: string | null;
  candidateCount: number;
  candidates: { technicianId: string; bayId: string; score: number }[];
  window: { start: string; end: string; durationMinutes: number };
}

const availabilityUrl = (params: Record<string, string>) =>
  `/availability?${new URLSearchParams(params).toString()}`;

describe('GET /availability (integration)', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    // The cache is disabled here so each assertion reflects the live database
    // rather than a previous test's answer. Cache behaviour has its own tests.
    harness = await createHarness({ AVAILABILITY_CACHE_ENABLED: 'false' });
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await resetAndSeed(harness);
  });

  it('returns every free technician/bay pair in an empty shop', async () => {
    const res = await get<AvailabilityResponse>(
      harness.baseUrl,
      availabilityUrl({
        dealershipId: 'd_northside',
        serviceTypeId: 'st_oil',
        start: NINE_AM_CST,
      }),
    );

    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    // Two active technicians with 'oil_change' x two active bays.
    expect(res.body.candidateCount).toBe(4);
    expect(res.body.candidates.map((c) => c.technicianId)).not.toContain('t_chris');
    expect(res.body.candidates.map((c) => c.bayId)).not.toContain('b_north_3');
  });

  it('computes the window from the catalog duration', async () => {
    const res = await get<AvailabilityResponse>(
      harness.baseUrl,
      availabilityUrl({
        dealershipId: 'd_northside',
        serviceTypeId: 'st_brakes',
        start: NINE_AM_CST,
      }),
    );

    expect(res.body.window).toMatchObject({
      start: '2025-02-03T15:00:00.000Z',
      end: '2025-02-03T16:30:00.000Z',
      durationMinutes: 90,
    });
  });

  it('drops a technician and bay once they are booked', async () => {
    const booked = await post(harness.baseUrl, '/appointments', northsideOilChange());
    expect(booked.status).toBe(201);

    const res = await get<AvailabilityResponse>(
      harness.baseUrl,
      availabilityUrl({
        dealershipId: 'd_northside',
        serviceTypeId: 'st_oil',
        start: NINE_AM_CST,
      }),
    );

    expect(res.body.candidateCount).toBe(1);
    expect(res.body.candidates[0].technicianId).not.toBe(booked.body.technicianId);
    expect(res.body.candidates[0].bayId).not.toBe(booked.body.bayId);
  });

  it('keeps a resource available for the slot immediately after its booking', async () => {
    await post(harness.baseUrl, '/appointments', northsideOilChange());

    // 09:30 local — abuts the 09:00–09:30 booking without overlapping it.
    const res = await get<AvailabilityResponse>(
      harness.baseUrl,
      availabilityUrl({
        dealershipId: 'd_northside',
        serviceTypeId: 'st_oil',
        start: '2025-02-03T15:30:00Z',
      }),
    );

    expect(res.body.candidateCount).toBe(4);
  });

  it('ranks the least-fragmenting pair first', async () => {
    const booked = await post(harness.baseUrl, '/appointments', northsideOilChange());

    const res = await get<AvailabilityResponse>(
      harness.baseUrl,
      availabilityUrl({
        dealershipId: 'd_northside',
        serviceTypeId: 'st_oil',
        start: '2025-02-03T15:30:00Z',
      }),
    );

    // Continuing on the resources that just finished a job leaves the other
    // technician and bay free as an unbroken block.
    expect(res.body.candidates[0].technicianId).toBe(booked.body.technicianId);
    expect(res.body.candidates[0].bayId).toBe(booked.body.bayId);
    expect(res.body.candidates[0].score).toBeGreaterThan(0);
  });

  it('reports NO_TECHNICIAN_AVAILABLE with a 200, not an error', async () => {
    const res = await get<AvailabilityResponse>(
      harness.baseUrl,
      availabilityUrl({
        dealershipId: 'd_southgate',
        serviceTypeId: 'st_transmission_south',
        start: TEN_AM_CST,
      }),
    );

    expect(res.status).toBe(200);
    expect(res.body.available).toBe(false);
    expect(res.body.reason).toBe('NO_TECHNICIAN_AVAILABLE');
    expect(res.body.candidates).toEqual([]);
  });

  it('422s outside business hours', async () => {
    const res = await get<AvailabilityResponse>(
      harness.baseUrl,
      availabilityUrl({
        dealershipId: 'd_northside',
        serviceTypeId: 'st_oil',
        start: '2025-02-03T13:00:00Z',
      }),
    );

    expect(res.status).toBe(422);
  });

  it('404s on an unknown dealership', async () => {
    const res = await get(
      harness.baseUrl,
      availabilityUrl({ dealershipId: 'd_ghost', serviceTypeId: 'st_oil', start: NINE_AM_CST }),
    );

    expect(res.status).toBe(404);
    expect(res.body.reason).toBe('DEALERSHIP_NOT_FOUND');
  });

  it('400s on a missing start parameter', async () => {
    const res = await get(
      harness.baseUrl,
      availabilityUrl({ dealershipId: 'd_northside', serviceTypeId: 'st_oil' }),
    );

    expect(res.status).toBe(400);
  });
});

describe('GET /dealerships/:id/service-types (integration)', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await createHarness();
    await resetAndSeed(harness);
  });

  afterAll(async () => {
    await harness.close();
  });

  it('lists the catalog with durations and required skills', async () => {
    const res = await get<{ serviceTypes: { id: string; durationMinutes: number }[] }>(
      harness.baseUrl,
      '/dealerships/d_northside/service-types',
    );

    expect(res.status).toBe(200);
    expect(res.body.serviceTypes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'st_oil', durationMinutes: 30, requiredSkill: 'oil_change' }),
        expect.objectContaining({ id: 'st_brakes', durationMinutes: 90, requiredSkill: 'brakes' }),
      ]),
    );
  });

  it('404s for an unknown dealership', async () => {
    const res = await get(harness.baseUrl, '/dealerships/d_ghost/service-types');
    expect(res.status).toBe(404);
  });
});

describe('GET /health and /metrics (integration)', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await createHarness();
    await resetAndSeed(harness);
  });

  afterAll(async () => {
    await harness.close();
  });

  it('reports liveness', async () => {
    const res = await get(harness.baseUrl, '/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('serves Swagger UI at /docs', async () => {
    const res = await fetch(`${harness.baseUrl}/docs/`);
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain('swagger-ui');
    expect(html).toContain('Unified Service Scheduler API');
  });

  it('serves the raw contract at /openapi.yaml for client codegen', async () => {
    const res = await fetch(`${harness.baseUrl}/openapi.yaml`);
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(body).toContain('openapi: 3.1.0');
    // The served copy must be the repository contract, not a regenerated one.
    expect(body).toContain('/appointments');
    expect(body).toContain('NO_TECHNICIAN_AVAILABLE');
  });

  it('exposes booking metrics in Prometheus format', async () => {
    await post(harness.baseUrl, '/appointments', northsideOilChange());

    const res = await fetch(`${harness.baseUrl}/metrics`);
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(text).toContain('scheduler_bookings_confirmed_total');
    expect(text).toContain('scheduler_booking_duration_seconds');
    expect(text).toMatch(/scheduler_bookings_confirmed_total\{dealership_id="d_northside"\} [1-9]/);
  });
});
