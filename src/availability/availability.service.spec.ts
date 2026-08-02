import { AvailabilityService } from './availability.service';
import { PrismaService } from '../db/prisma.service';
import { ResourcesService } from '../resources/resources.service';
import { CatalogService } from '../catalog/catalog.service';
import { AvailabilityCache } from './availability.cache';
import { MetricsService } from '../metrics/metrics.service';
import { ReasonCode } from '../common/errors';

const DEALERSHIP = {
  id: 'd_1',
  name: 'Northside',
  timezone: 'America/Chicago',
  openTime: '08:00',
  closeTime: '18:00',
};

const OIL_CHANGE = {
  id: 'st_oil',
  dealershipId: 'd_1',
  name: 'Oil Change',
  durationMinutes: 30,
  requiredSkill: 'oil_change',
};

// 09:00 local (CST) on a normal weekday.
const NINE_AM_LOCAL = new Date('2025-02-03T15:00:00Z');

function makeService(overrides: {
  technicians?: unknown[];
  bays?: unknown[];
  appointments?: unknown[];
  serviceType?: unknown;
  dealership?: unknown;
  cached?: unknown;
}) {
  const prisma = {
    appointment: { findMany: jest.fn().mockResolvedValue(overrides.appointments ?? []) },
  } as unknown as PrismaService;

  const resources = {
    getDealershipOrThrow: jest.fn().mockResolvedValue(overrides.dealership ?? DEALERSHIP),
    findQualifiedTechnicians: jest.fn().mockResolvedValue(overrides.technicians ?? []),
    findActiveBays: jest.fn().mockResolvedValue(overrides.bays ?? []),
  } as unknown as ResourcesService;

  const catalog = {
    getServiceTypeOrThrow: jest.fn().mockResolvedValue(overrides.serviceType ?? OIL_CHANGE),
  } as unknown as CatalogService;

  const cache = {
    get: jest.fn().mockResolvedValue(overrides.cached ?? null),
    set: jest.fn().mockResolvedValue(undefined),
    invalidate: jest.fn().mockResolvedValue(undefined),
  } as unknown as AvailabilityCache;

  return {
    service: new AvailabilityService(prisma, resources, catalog, cache, new MetricsService()),
    prisma: prisma as unknown as { appointment: { findMany: jest.Mock } },
    resources: resources as unknown as { findQualifiedTechnicians: jest.Mock },
    cache: cache as unknown as { get: jest.Mock; set: jest.Mock },
  };
}

const tech = (id: string) => ({ id, name: id, dealershipId: 'd_1', skills: ['oil_change'], active: true });
const bay = (id: string) => ({ id, name: id, dealershipId: 'd_1', active: true });
const appt = (technicianId: string, bayId: string, start: string, end: string) => ({
  technicianId,
  bayId,
  startAt: new Date(start),
  endAt: new Date(end),
});

describe('AvailabilityService.find', () => {
  it('computes the window from the service duration, not from the request', async () => {
    const { service } = makeService({ technicians: [tech('t_1')], bays: [bay('b_1')] });

    const result = await service.find({
      dealershipId: 'd_1',
      serviceTypeId: 'st_oil',
      desiredStart: NINE_AM_LOCAL,
    });

    expect(result.window.start.toISOString()).toBe('2025-02-03T15:00:00.000Z');
    expect(result.window.end.toISOString()).toBe('2025-02-03T15:30:00.000Z');
  });

  it('queries only technicians holding the required skill', async () => {
    const { service, resources } = makeService({ technicians: [tech('t_1')], bays: [bay('b_1')] });

    await service.find({
      dealershipId: 'd_1',
      serviceTypeId: 'st_oil',
      desiredStart: NINE_AM_LOCAL,
    });

    expect(resources.findQualifiedTechnicians).toHaveBeenCalledWith('d_1', 'oil_change');
  });

  it('returns every free technician/bay pair, best first', async () => {
    const { service } = makeService({
      technicians: [tech('t_1'), tech('t_2')],
      bays: [bay('b_1'), bay('b_2')],
    });

    const result = await service.find({
      dealershipId: 'd_1',
      serviceTypeId: 'st_oil',
      desiredStart: NINE_AM_LOCAL,
    });

    expect(result.candidates).toHaveLength(4);
    expect(result.unavailableReason).toBeNull();
  });

  it('excludes a technician already booked in the window', async () => {
    const { service } = makeService({
      technicians: [tech('t_busy'), tech('t_free')],
      bays: [bay('b_1')],
      appointments: [appt('t_busy', 'b_other', '2025-02-03T15:15:00Z', '2025-02-03T15:45:00Z')],
    });

    const result = await service.find({
      dealershipId: 'd_1',
      serviceTypeId: 'st_oil',
      desiredStart: NINE_AM_LOCAL,
    });

    expect(result.candidates.map((c) => c.technicianId)).toEqual(['t_free']);
  });

  it('excludes a bay already booked in the window', async () => {
    const { service } = makeService({
      technicians: [tech('t_1')],
      bays: [bay('b_busy'), bay('b_free')],
      appointments: [appt('t_other', 'b_busy', '2025-02-03T15:15:00Z', '2025-02-03T15:45:00Z')],
    });

    const result = await service.find({
      dealershipId: 'd_1',
      serviceTypeId: 'st_oil',
      desiredStart: NINE_AM_LOCAL,
    });

    expect(result.candidates.map((c) => c.bayId)).toEqual(['b_free']);
  });

  it('keeps a resource whose booking merely abuts the window', async () => {
    const { service } = makeService({
      technicians: [tech('t_1')],
      bays: [bay('b_1')],
      appointments: [appt('t_1', 'b_1', '2025-02-03T14:30:00Z', '2025-02-03T15:00:00Z')],
    });

    const result = await service.find({
      dealershipId: 'd_1',
      serviceTypeId: 'st_oil',
      desiredStart: NINE_AM_LOCAL,
    });

    expect(result.candidates).toHaveLength(1);
    // Adjacent work makes this the preferred, least-fragmenting choice.
    expect(result.candidates[0].score).toBeGreaterThan(0);
  });

  it('reports NO_TECHNICIAN_AVAILABLE when nobody holds the skill', async () => {
    const { service } = makeService({ technicians: [], bays: [bay('b_1')] });

    const result = await service.find({
      dealershipId: 'd_1',
      serviceTypeId: 'st_oil',
      desiredStart: NINE_AM_LOCAL,
    });

    expect(result.candidates).toEqual([]);
    expect(result.unavailableReason).toBe(ReasonCode.NO_TECHNICIAN_AVAILABLE);
  });

  it('reports NO_TECHNICIAN_AVAILABLE when every qualified technician is busy', async () => {
    const { service } = makeService({
      technicians: [tech('t_1')],
      bays: [bay('b_1')],
      appointments: [appt('t_1', 'b_other', '2025-02-03T15:00:00Z', '2025-02-03T15:30:00Z')],
    });

    const result = await service.find({
      dealershipId: 'd_1',
      serviceTypeId: 'st_oil',
      desiredStart: NINE_AM_LOCAL,
    });

    expect(result.unavailableReason).toBe(ReasonCode.NO_TECHNICIAN_AVAILABLE);
  });

  it('reports NO_BAY_AVAILABLE when every bay is occupied', async () => {
    const { service } = makeService({
      technicians: [tech('t_1')],
      bays: [bay('b_1')],
      appointments: [appt('t_other', 'b_1', '2025-02-03T15:00:00Z', '2025-02-03T15:30:00Z')],
    });

    const result = await service.find({
      dealershipId: 'd_1',
      serviceTypeId: 'st_oil',
      desiredStart: NINE_AM_LOCAL,
    });

    expect(result.unavailableReason).toBe(ReasonCode.NO_BAY_AVAILABLE);
  });

  it('rejects a window outside business hours with 422', async () => {
    const { service } = makeService({ technicians: [tech('t_1')], bays: [bay('b_1')] });

    // 07:00 local, before an 08:00 opening.
    await expect(
      service.find({
        dealershipId: 'd_1',
        serviceTypeId: 'st_oil',
        desiredStart: new Date('2025-02-03T13:00:00Z'),
      }),
    ).rejects.toMatchObject({ reason: ReasonCode.OUTSIDE_BUSINESS_HOURS });
  });

  it('rejects a service type belonging to another dealership with 422', async () => {
    const { service } = makeService({
      serviceType: { ...OIL_CHANGE, dealershipId: 'd_other' },
      technicians: [tech('t_1')],
      bays: [bay('b_1')],
    });

    await expect(
      service.find({
        dealershipId: 'd_1',
        serviceTypeId: 'st_oil',
        desiredStart: NINE_AM_LOCAL,
      }),
    ).rejects.toMatchObject({ reason: ReasonCode.SERVICE_TYPE_WRONG_DEALERSHIP });
  });

  describe('caching', () => {
    it('serves a cache hit without touching the database', async () => {
      const { service, prisma } = makeService({
        cached: {
          candidates: [
            { technicianId: 't_c', technicianName: 't_c', bayId: 'b_c', bayName: 'b_c', score: 0 },
          ],
          unavailableReason: null,
        },
      });

      const result = await service.find({
        dealershipId: 'd_1',
        serviceTypeId: 'st_oil',
        desiredStart: NINE_AM_LOCAL,
      });

      expect(result.candidates.map((c) => c.technicianId)).toEqual(['t_c']);
      expect(prisma.appointment.findMany).not.toHaveBeenCalled();
    });

    it('stores the computed result for the next reader', async () => {
      const { service, cache } = makeService({ technicians: [tech('t_1')], bays: [bay('b_1')] });

      await service.find({
        dealershipId: 'd_1',
        serviceTypeId: 'st_oil',
        desiredStart: NINE_AM_LOCAL,
      });

      expect(cache.set).toHaveBeenCalledWith(
        'd_1',
        'st_oil',
        expect.anything(),
        expect.objectContaining({ unavailableReason: null }),
      );
    });

    it('caches a negative answer too', async () => {
      const { service, cache } = makeService({ technicians: [], bays: [bay('b_1')] });

      await service.find({
        dealershipId: 'd_1',
        serviceTypeId: 'st_oil',
        desiredStart: NINE_AM_LOCAL,
      });

      expect(cache.set).toHaveBeenCalledWith(
        'd_1',
        'st_oil',
        expect.anything(),
        expect.objectContaining({ unavailableReason: ReasonCode.NO_TECHNICIAN_AVAILABLE }),
      );
    });

    it('is never consulted before business-hours validation', async () => {
      const { service, cache } = makeService({});

      await expect(
        service.find({
          dealershipId: 'd_1',
          serviceTypeId: 'st_oil',
          desiredStart: new Date('2025-02-03T13:00:00Z'),
        }),
      ).rejects.toBeDefined();

      // An out-of-hours request is invalid regardless of who is free; caching
      // must not be able to turn it into a 200.
      expect(cache.get).not.toHaveBeenCalled();
    });
  });

  it('only considers confirmed appointments as blocking', async () => {
    const { service, prisma } = makeService({ technicians: [tech('t_1')], bays: [bay('b_1')] });

    await service.find({
      dealershipId: 'd_1',
      serviceTypeId: 'st_oil',
      desiredStart: NINE_AM_LOCAL,
    });

    expect(prisma.appointment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: 'CONFIRMED' }) }),
    );
  });
});
