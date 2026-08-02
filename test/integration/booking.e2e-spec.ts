import {
  NINE_AM_CST,
  TEN_AM_CST,
  TestHarness,
  createHarness,
  del,
  get,
  northsideOilChange,
  post,
  resetAndSeed,
  southgateOilChange,
} from '../helpers';

describe('POST /appointments (integration)', () => {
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

  describe('the confirmed appointment record', () => {
    it('persists a row linking customer, vehicle, technician and bay', async () => {
      const res = await post(harness.baseUrl, '/appointments', northsideOilChange());

      expect(res.status).toBe(201);

      const persisted = await harness.prisma.appointment.findUnique({
        where: { id: res.body.appointmentId as string },
        include: { customer: true, vehicle: true, technician: true, bay: true, serviceType: true },
      });

      expect(persisted).not.toBeNull();
      expect(persisted).toMatchObject({
        status: 'CONFIRMED',
        customerId: 'c_maria',
        vehicleId: 'v_maria_civic',
        dealershipId: 'd_northside',
        serviceTypeId: 'st_oil',
      });
      // All four associations resolve — the acceptance criterion, checked
      // against the database rather than the response body.
      expect(persisted!.customer.id).toBe('c_maria');
      expect(persisted!.vehicle.id).toBe('v_maria_civic');
      expect(persisted!.technician.dealershipId).toBe('d_northside');
      expect(persisted!.bay.dealershipId).toBe('d_northside');
    });

    it('stores the window as [start, start + duration)', async () => {
      const res = await post(harness.baseUrl, '/appointments', northsideOilChange());

      const persisted = await harness.prisma.appointment.findUniqueOrThrow({
        where: { id: res.body.appointmentId as string },
      });

      expect(persisted.startAt.toISOString()).toBe('2025-02-03T15:00:00.000Z');
      // st_oil is 30 minutes.
      expect(persisted.endAt.toISOString()).toBe('2025-02-03T15:30:00.000Z');
    });

    it('generates the `during` range in the database', async () => {
      const res = await post(harness.baseUrl, '/appointments', northsideOilChange());

      const [row] = await harness.prisma.$queryRawUnsafe<{ during: string }[]>(
        `SELECT during::text FROM appointment WHERE id = $1`,
        res.body.appointmentId,
      );

      expect(row.during).toBe('["2025-02-03 15:00:00+00","2025-02-03 15:30:00+00")');
    });

    it('assigns a qualified technician', async () => {
      const res = await post(
        harness.baseUrl,
        '/appointments',
        northsideOilChange({ serviceTypeId: 'st_brakes', desiredStart: TEN_AM_CST }),
      );

      expect(res.status).toBe(201);
      // Only Alice holds 'brakes' and is active; Chris has the skill but is not.
      expect(res.body.technicianId).toBe('t_alice');
    });

    it('never assigns an inactive bay', async () => {
      const res = await post(harness.baseUrl, '/appointments', northsideOilChange());
      expect(res.body.bayId).not.toBe('b_north_3');
    });
  });

  describe('rejections', () => {
    it('409s when no qualified technician exists', async () => {
      const res = await post(
        harness.baseUrl,
        '/appointments',
        southgateOilChange({ serviceTypeId: 'st_transmission_south' }),
      );

      expect(res.status).toBe(409);
      expect(res.body.reason).toBe('NO_TECHNICIAN_AVAILABLE');
    });

    it('409s when the only bay is already occupied', async () => {
      await post(harness.baseUrl, '/appointments', southgateOilChange());

      const second = await post(harness.baseUrl, '/appointments', southgateOilChange());

      expect(second.status).toBe(409);
      expect(await harness.prisma.appointment.count({ where: { status: 'CONFIRMED' } })).toBe(1);
    });

    it('422s outside business hours', async () => {
      const res = await post(
        harness.baseUrl,
        '/appointments',
        // 07:00 local, before the 08:00 opening.
        northsideOilChange({ desiredStart: '2025-02-03T13:00:00Z' }),
      );

      expect(res.status).toBe(422);
      expect(res.body.reason).toBe('OUTSIDE_BUSINESS_HOURS');
    });

    it('422s when a service would still be running at closing time', async () => {
      const res = await post(
        harness.baseUrl,
        '/appointments',
        // 90-minute brake service starting 17:30 local.
        northsideOilChange({ serviceTypeId: 'st_brakes', desiredStart: '2025-02-03T23:30:00Z' }),
      );

      expect(res.status).toBe(422);
      expect(res.body.details).toMatchObject({ violation: 'ENDS_AFTER_CLOSING' });
    });

    it('422s when the vehicle belongs to another customer', async () => {
      const res = await post(
        harness.baseUrl,
        '/appointments',
        northsideOilChange({ vehicleId: 'v_john_f150' }),
      );

      expect(res.status).toBe(422);
      expect(res.body.reason).toBe('VEHICLE_NOT_OWNED_BY_CUSTOMER');
    });

    it.each([
      ['customer', { customerId: 'c_ghost' }, 'CUSTOMER_NOT_FOUND'],
      ['vehicle', { vehicleId: 'v_ghost' }, 'VEHICLE_NOT_FOUND'],
      ['dealership', { dealershipId: 'd_ghost' }, 'DEALERSHIP_NOT_FOUND'],
      ['service type', { serviceTypeId: 'st_ghost' }, 'SERVICE_TYPE_NOT_FOUND'],
    ])('404s on an unknown %s', async (_label, override, reason) => {
      const res = await post(harness.baseUrl, '/appointments', northsideOilChange(override));

      expect(res.status).toBe(404);
      expect(res.body.reason).toBe(reason);
    });

    it('400s on a malformed payload without touching the database', async () => {
      const res = await post(harness.baseUrl, '/appointments', { customerId: 'c_maria' });

      expect(res.status).toBe(400);
      expect(res.body.reason).toBe('VALIDATION_FAILED');
      expect(await harness.prisma.appointment.count()).toBe(0);
    });

    it('rejects a service type belonging to a different dealership', async () => {
      const res = await post(
        harness.baseUrl,
        '/appointments',
        northsideOilChange({ serviceTypeId: 'st_oil_south' }),
      );

      expect(res.status).toBe(422);
      expect(res.body.reason).toBe('SERVICE_TYPE_WRONG_DEALERSHIP');
    });
  });

  describe('idempotency', () => {
    it('returns the original appointment on retry instead of booking twice', async () => {
      const headers = { 'Idempotency-Key': 'order-1' };

      const first = await post(harness.baseUrl, '/appointments', southgateOilChange(), headers);
      const retry = await post(harness.baseUrl, '/appointments', southgateOilChange(), headers);

      expect(first.status).toBe(201);
      expect(retry.status).toBe(200);
      expect(retry.headers.get('idempotent-replay')).toBe('true');
      expect(retry.body.appointmentId).toBe(first.body.appointmentId);
      expect(await harness.prisma.appointment.count({ where: { status: 'CONFIRMED' } })).toBe(1);
    });

    it('treats different keys as different requests', async () => {
      const a = await post(harness.baseUrl, '/appointments', northsideOilChange(), {
        'Idempotency-Key': 'order-a',
      });
      const b = await post(harness.baseUrl, '/appointments', northsideOilChange(), {
        'Idempotency-Key': 'order-b',
      });

      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      expect(a.body.appointmentId).not.toBe(b.body.appointmentId);
    });

    it('replays consistently under concurrent retries of the same key', async () => {
      const headers = { 'Idempotency-Key': 'order-concurrent' };

      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          post(harness.baseUrl, '/appointments', southgateOilChange(), headers),
        ),
      );

      const ids = new Set(
        results.filter((r) => r.status < 400).map((r) => r.body.appointmentId as string),
      );
      expect(ids.size).toBe(1);
      expect(await harness.prisma.appointment.count({ where: { status: 'CONFIRMED' } })).toBe(1);
    });
  });

  describe('GET and DELETE /appointments/:id', () => {
    it('fetches a confirmed appointment', async () => {
      const created = await post(harness.baseUrl, '/appointments', northsideOilChange());

      const fetched = await get(harness.baseUrl, `/appointments/${created.body.appointmentId}`);

      expect(fetched.status).toBe(200);
      expect(fetched.body).toMatchObject({
        appointmentId: created.body.appointmentId,
        status: 'CONFIRMED',
        window: { start: NINE_AM_CST.replace('Z', '.000Z') },
      });
    });

    it('404s for an unknown appointment', async () => {
      const res = await get(harness.baseUrl, '/appointments/a_ghost');
      expect(res.status).toBe(404);
      expect(res.body.reason).toBe('APPOINTMENT_NOT_FOUND');
    });

    it('cancelling frees the slot for someone else', async () => {
      const first = await post(harness.baseUrl, '/appointments', southgateOilChange());
      // Southgate has one technician and one bay, so the slot is now full.
      expect((await post(harness.baseUrl, '/appointments', southgateOilChange())).status).toBe(409);

      const cancelled = await del(harness.baseUrl, `/appointments/${first.body.appointmentId}`);
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.status).toBe('CANCELLED');

      const rebooked = await post(harness.baseUrl, '/appointments', southgateOilChange());
      expect(rebooked.status).toBe(201);
      expect(rebooked.body.appointmentId).not.toBe(first.body.appointmentId);
    });

    it('keeps the cancelled row for audit rather than deleting it', async () => {
      const created = await post(harness.baseUrl, '/appointments', southgateOilChange());
      await del(harness.baseUrl, `/appointments/${created.body.appointmentId}`);

      const row = await harness.prisma.appointment.findUniqueOrThrow({
        where: { id: created.body.appointmentId as string },
      });

      expect(row.status).toBe('CANCELLED');
      expect(row.cancelledAt).not.toBeNull();
    });

    it('is idempotent when cancelling twice', async () => {
      const created = await post(harness.baseUrl, '/appointments', southgateOilChange());

      const first = await del(harness.baseUrl, `/appointments/${created.body.appointmentId}`);
      const second = await del(harness.baseUrl, `/appointments/${created.body.appointmentId}`);

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body.cancelledAt).toBe(first.body.cancelledAt);
    });
  });
});
