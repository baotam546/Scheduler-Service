/**
 * Deterministic demo data.
 *
 * Fixed IDs so `scripts/demo.sh` and `scripts/race.sh` can reference entities
 * literally, and so re-running the seed is idempotent (every write is an upsert).
 *
 * Two dealerships, shaped for the two things worth demonstrating:
 *
 *  - d_northside — several technicians and bays. The happy path: a booking
 *    succeeds and the scheduler picks a (technician, bay) pair for you.
 *  - d_southgate — exactly ONE qualified technician and ONE bay. This is the
 *    race target: fire N concurrent identical bookings at it and exactly one
 *    can possibly win.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  // --- Dealerships ---------------------------------------------------------
  const northside = {
    id: 'd_northside',
    name: 'Northside Motors',
    timezone: 'America/Chicago',
    openTime: '08:00',
    closeTime: '18:00',
  };
  const southgate = {
    id: 'd_southgate',
    name: 'Southgate Auto Care',
    timezone: 'America/Chicago',
    openTime: '09:00',
    closeTime: '17:00',
  };

  for (const d of [northside, southgate]) {
    await prisma.dealership.upsert({ where: { id: d.id }, create: d, update: d });
  }

  // --- Service catalog -----------------------------------------------------
  const serviceTypes = [
    {
      id: 'st_oil',
      dealershipId: northside.id,
      name: 'Oil Change',
      durationMinutes: 30,
      requiredSkill: 'oil_change',
    },
    {
      id: 'st_brakes',
      dealershipId: northside.id,
      name: 'Brake Service',
      durationMinutes: 90,
      requiredSkill: 'brakes',
    },
    {
      id: 'st_diag',
      dealershipId: northside.id,
      name: 'Diagnostics',
      durationMinutes: 60,
      requiredSkill: 'diagnostics',
    },
    {
      id: 'st_oil_south',
      dealershipId: southgate.id,
      name: 'Oil Change',
      durationMinutes: 30,
      requiredSkill: 'oil_change',
    },
    {
      // Nobody at Southgate holds this skill — the deterministic 409 case.
      id: 'st_transmission_south',
      dealershipId: southgate.id,
      name: 'Transmission Service',
      durationMinutes: 120,
      requiredSkill: 'transmission',
    },
  ];
  for (const s of serviceTypes) {
    await prisma.serviceType.upsert({ where: { id: s.id }, create: s, update: s });
  }

  // --- Technicians ---------------------------------------------------------
  const technicians = [
    {
      id: 't_alice',
      dealershipId: northside.id,
      name: 'Alice Nguyen',
      skills: ['oil_change', 'brakes'],
      active: true,
    },
    {
      id: 't_ben',
      dealershipId: northside.id,
      name: 'Ben Carter',
      skills: ['oil_change', 'diagnostics'],
      active: true,
    },
    {
      // Inactive: proves the availability filter honours the active flag.
      id: 't_chris',
      dealershipId: northside.id,
      name: 'Chris Patel',
      skills: ['oil_change', 'brakes', 'diagnostics'],
      active: false,
    },
    {
      // The only qualified technician at Southgate.
      id: 't_dana',
      dealershipId: southgate.id,
      name: 'Dana Lopez',
      skills: ['oil_change'],
      active: true,
    },
  ];
  for (const t of technicians) {
    await prisma.technician.upsert({ where: { id: t.id }, create: t, update: t });
  }

  // --- Bays ----------------------------------------------------------------
  const bays = [
    { id: 'b_north_1', dealershipId: northside.id, name: 'Bay 1', active: true },
    { id: 'b_north_2', dealershipId: northside.id, name: 'Bay 2', active: true },
    { id: 'b_north_3', dealershipId: northside.id, name: 'Bay 3 (under maintenance)', active: false },
    // The only bay at Southgate.
    { id: 'b_south_1', dealershipId: southgate.id, name: 'Bay 1', active: true },
  ];
  for (const b of bays) {
    await prisma.serviceBay.upsert({ where: { id: b.id }, create: b, update: b });
  }

  // --- Customers & vehicles ------------------------------------------------
  const customers = [
    { id: 'c_maria', name: 'Maria Silva', email: 'maria@example.com', phone: '+1-555-0101' },
    { id: 'c_john', name: 'John Osei', email: 'john@example.com', phone: '+1-555-0102' },
  ];
  for (const c of customers) {
    await prisma.customer.upsert({ where: { id: c.id }, create: c, update: c });
  }

  const vehicles = [
    { id: 'v_maria_civic', customerId: 'c_maria', vin: '1HGES16503L000001', make: 'Honda', model: 'Civic', year: 2021 },
    { id: 'v_maria_crv', customerId: 'c_maria', vin: '1HGES16503L000002', make: 'Honda', model: 'CR-V', year: 2019 },
    // Belongs to John — using it with c_maria is the 422 ownership case.
    { id: 'v_john_f150', customerId: 'c_john', vin: '1FTFW1E50MF000003', make: 'Ford', model: 'F-150', year: 2022 },
  ];
  for (const v of vehicles) {
    await prisma.vehicle.upsert({ where: { id: v.id }, create: v, update: v });
  }

  // eslint-disable-next-line no-console
  console.log(
    `seeded: ${[northside, southgate].length} dealerships, ${serviceTypes.length} service types, ` +
      `${technicians.length} technicians, ${bays.length} bays, ${customers.length} customers, ` +
      `${vehicles.length} vehicles`,
  );
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (err) => {
    // eslint-disable-next-line no-console
    console.error('seed failed:', err);
    await prisma.$disconnect();
    process.exit(1);
  });
