import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import Redis from 'ioredis';
import { AppModule } from '../src/app.module';
import { HttpExceptionFilter } from '../src/common/http-exception.filter';
import { mountOpenApi } from '../src/common/openapi';

export interface TestHarness {
  app: INestApplication;
  prisma: PrismaClient;
  redis: Redis;
  baseUrl: string;
  close: () => Promise<void>;
}

/**
 * Boots the real application against the containers started in global setup,
 * listening on an ephemeral port.
 *
 * Real HTTP rather than in-process injection, because the concurrency suite
 * needs genuinely parallel requests arriving over sockets — supertest's
 * per-call server lifecycle would serialise them and quietly turn the headline
 * test into a sequential one that proves nothing.
 */
export async function createHarness(env: Record<string, string> = {}): Promise<TestHarness> {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

  const app = moduleRef.createNestApplication({ logger: false });
  app.useGlobalFilters(new HttpExceptionFilter());
  mountOpenApi(app);
  await app.init();
  await app.listen(0);

  const url = await app.getUrl();
  // getUrl() reports the IPv6 wildcard on some hosts; fetch cannot dial it.
  const baseUrl = url.replace('[::1]', '127.0.0.1').replace('0.0.0.0', '127.0.0.1');

  const prisma = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
  const redis = new Redis(process.env.REDIS_URL as string);

  return {
    app,
    prisma,
    redis,
    baseUrl,
    close: async () => {
      await prisma.$disconnect();
      redis.disconnect();
      await app.close();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

/** Deterministic fixtures, mirroring scripts/seed.ts but scoped to the tests. */
export const FIXTURES = {
  northside: {
    id: 'd_northside',
    name: 'Northside Motors',
    timezone: 'America/Chicago',
    openTime: '08:00',
    closeTime: '18:00',
  },
  southgate: {
    id: 'd_southgate',
    name: 'Southgate Auto Care',
    timezone: 'America/Chicago',
    openTime: '09:00',
    closeTime: '17:00',
  },
};

/**
 * 09:00 and 10:00 local time at both dealerships on a plain winter weekday
 * (CST, UTC-6). Fixed instants keep assertions readable.
 */
export const NINE_AM_CST = '2025-02-03T15:00:00Z';
export const TEN_AM_CST = '2025-02-03T16:00:00Z';

/**
 * Restores a known state between tests.
 *
 * Redis must be flushed alongside the database. Truncating tables is an
 * out-of-band write that the application never sees, so its availability cache
 * would still be advertising — or denying — slots for data that no longer
 * exists. In production the same staleness is bounded by the cache TTL and by
 * invalidation on every booking; here it has to be explicit, because the tests
 * rewrite the world between cases.
 */
export async function resetAndSeed(harness: TestHarness): Promise<void> {
  const { prisma, redis } = harness;
  await redis.flushall();

  // Order matters: appointments reference everything else.
  await prisma.appointment.deleteMany();
  await prisma.serviceType.deleteMany();
  await prisma.technician.deleteMany();
  await prisma.serviceBay.deleteMany();
  await prisma.vehicle.deleteMany();
  await prisma.customer.deleteMany();
  await prisma.dealership.deleteMany();

  await prisma.dealership.createMany({ data: [FIXTURES.northside, FIXTURES.southgate] });

  await prisma.serviceType.createMany({
    data: [
      {
        id: 'st_oil',
        dealershipId: 'd_northside',
        name: 'Oil Change',
        durationMinutes: 30,
        requiredSkill: 'oil_change',
      },
      {
        id: 'st_brakes',
        dealershipId: 'd_northside',
        name: 'Brake Service',
        durationMinutes: 90,
        requiredSkill: 'brakes',
      },
      {
        id: 'st_oil_south',
        dealershipId: 'd_southgate',
        name: 'Oil Change',
        durationMinutes: 30,
        requiredSkill: 'oil_change',
      },
      {
        id: 'st_transmission_south',
        dealershipId: 'd_southgate',
        name: 'Transmission Service',
        durationMinutes: 120,
        requiredSkill: 'transmission',
      },
    ],
  });

  await prisma.technician.createMany({
    data: [
      {
        id: 't_alice',
        dealershipId: 'd_northside',
        name: 'Alice',
        skills: ['oil_change', 'brakes'],
        active: true,
      },
      {
        id: 't_ben',
        dealershipId: 'd_northside',
        name: 'Ben',
        skills: ['oil_change'],
        active: true,
      },
      {
        id: 't_chris',
        dealershipId: 'd_northside',
        name: 'Chris',
        skills: ['oil_change', 'brakes'],
        active: false,
      },
      // The single qualified technician at Southgate — the race target.
      {
        id: 't_dana',
        dealershipId: 'd_southgate',
        name: 'Dana',
        skills: ['oil_change'],
        active: true,
      },
    ],
  });

  await prisma.serviceBay.createMany({
    data: [
      { id: 'b_north_1', dealershipId: 'd_northside', name: 'Bay 1', active: true },
      { id: 'b_north_2', dealershipId: 'd_northside', name: 'Bay 2', active: true },
      { id: 'b_north_3', dealershipId: 'd_northside', name: 'Bay 3', active: false },
      // The single bay at Southgate.
      { id: 'b_south_1', dealershipId: 'd_southgate', name: 'Bay 1', active: true },
    ],
  });

  await prisma.customer.createMany({
    data: [
      { id: 'c_maria', name: 'Maria', email: 'maria@example.com' },
      { id: 'c_john', name: 'John', email: 'john@example.com' },
    ],
  });

  await prisma.vehicle.createMany({
    data: [
      { id: 'v_maria_civic', customerId: 'c_maria', vin: 'VIN0001', make: 'Honda', model: 'Civic', year: 2021 },
      { id: 'v_john_f150', customerId: 'c_john', vin: 'VIN0002', make: 'Ford', model: 'F-150', year: 2022 },
    ],
  });
}

export interface BookingBody {
  customerId?: string;
  vehicleId?: string;
  dealershipId?: string;
  serviceTypeId?: string;
  desiredStart?: string;
}

export function northsideOilChange(overrides: BookingBody = {}): BookingBody {
  return {
    customerId: 'c_maria',
    vehicleId: 'v_maria_civic',
    dealershipId: 'd_northside',
    serviceTypeId: 'st_oil',
    desiredStart: NINE_AM_CST,
    ...overrides,
  };
}

export function southgateOilChange(overrides: BookingBody = {}): BookingBody {
  return {
    customerId: 'c_maria',
    vehicleId: 'v_maria_civic',
    dealershipId: 'd_southgate',
    serviceTypeId: 'st_oil_south',
    desiredStart: TEN_AM_CST,
    ...overrides,
  };
}

export interface HttpResult<T = Record<string, unknown>> {
  status: number;
  body: T;
  headers: Headers;
}

export async function post<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult<T>> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T, headers: res.headers };
}

export async function get<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
): Promise<HttpResult<T>> {
  const res = await fetch(`${baseUrl}${path}`);
  return { status: res.status, body: (await res.json()) as T, headers: res.headers };
}

export async function del<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
): Promise<HttpResult<T>> {
  const res = await fetch(`${baseUrl}${path}`, { method: 'DELETE' });
  return { status: res.status, body: (await res.json()) as T, headers: res.headers };
}
