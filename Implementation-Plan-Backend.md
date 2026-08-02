# Implementation Plan — Unified Service Scheduler (Backend)

**Version:** 1.0
**Chosen layer:** Backend (REST API + persistent database)
**Client layer:** Stubbed via OpenAPI spec, cURL scripts, and a seed harness

---

## 1. Scope & Rationale

I am implementing the **backend** because the scenario's acceptance criteria are fundamentally server-side correctness problems:

1. **Resource-constrained booking** — a write path that validates inputs and reserves resources.
2. **Real-time availability check** — a read path that reasons about time windows for bays and technicians.
3. **Confirmed appointment record** — a durable, relational record linking customer, vehicle, technician, and bay.

The hard part — *never double-booking a bay or technician under concurrency* — cannot be demonstrated meaningfully on the frontend. The backend is where the guarantee must be proven, so that is where the effort goes. The client is stubbed with an OpenAPI contract and cURL harness.

**Acceptance criteria → verification mapping**

| Criterion | How the implementation satisfies it | How it's tested |
|---|---|---|
| Request appointment (vehicle, service type, dealership, time) | `POST /appointments` accepts the full request; validates entities exist and belong together | Contract + validation unit tests |
| Real-time availability of bay **and** technician for full duration | `GET /availability` + internal re-check inside the booking transaction | Availability unit tests + integration tests |
| Persistent confirmed Appointment linking all four entities | Row inserted in a transaction with FKs to customer/vehicle/technician/bay | Integration test asserts persisted row + associations |
| No double-booking | Redis lock + PostgreSQL `EXCLUDE` constraint | **Concurrency test**: N parallel identical requests → exactly 1 success |

---

## 2. Technology Stack

| Concern | Choice | Reason |
|---|---|---|
| Language / framework | **TypeScript + NestJS** | Typed, structured, first-class DI and testing; maps cleanly to the service boundaries in Part 1. (Java/Spring Boot is an equally valid substitute.) |
| Database | **PostgreSQL 16** | ACID + `tstzrange` + GiST `EXCLUDE` constraints — the decisive feature for overlap prevention. |
| Query/ORM | **Prisma** for schema/migrations + **raw SQL** for the exclusion constraint and the transactional booking | ORM ergonomics where safe; raw SQL where correctness demands exact control. |
| Locking / cache | **Redis** (ioredis) | Distributed advisory locks during booking; availability read cache. |
| API | **REST/JSON**, documented via **OpenAPI 3.1** | Broad client/DMS compatibility; contract stubs the frontend. |
| Validation | **Zod / class-validator** | Reject malformed requests at the edge. |
| Tests | **Jest** (unit + integration) + **Testcontainers** (real Postgres/Redis) | Real DB in integration tests so the constraint is genuinely exercised. |
| Observability | **OpenTelemetry** SDK; **pino** structured logs; `/metrics` for Prometheus | Traces, metrics, logs from day one. |
| Runtime | **Docker Compose** (app + Postgres + Redis) | One-command local bring-up. |

---

## 3. Data Model

```
customer(id, name, email, phone)
vehicle(id, customer_id → customer, vin, make, model, year)
dealership(id, name, timezone, open_time, close_time)
service_type(id, name, duration_minutes, required_skill)
technician(id, dealership_id → dealership, name, skills[], active)
service_bay(id, dealership_id → dealership, name, active)
appointment(
  id,
  customer_id → customer,
  vehicle_id → vehicle,
  dealership_id → dealership,
  service_type_id → service_type,
  technician_id → technician,
  bay_id → service_bay,
  during tstzrange,            -- [start, start + duration)
  status,                       -- CONFIRMED | CANCELLED
  created_at
)
```

**The core invariant, enforced by the database:**

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE appointment
  ADD CONSTRAINT no_bay_overlap
    EXCLUDE USING gist (bay_id WITH =, during WITH &&)
    WHERE (status = 'CONFIRMED'),
  ADD CONSTRAINT no_tech_overlap
    EXCLUDE USING gist (technician_id WITH =, during WITH &&)
    WHERE (status = 'CONFIRMED');
```

Two confirmed appointments can never overlap in time on the same bay or technician — regardless of application logic. This is the backstop the whole design leans on.

---

## 4. API Surface

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Liveness/readiness |
| `GET` | `/dealerships/{id}/service-types` | List services + durations |
| `GET` | `/availability?dealershipId&serviceTypeId&start` | Candidate (technician, bay) pairs free for the full window |
| `POST` | `/appointments` | Create a confirmed appointment |
| `GET` | `/appointments/{id}` | Fetch a confirmed appointment |
| `DELETE` | `/appointments/{id}` | Cancel (frees resources) |

**`POST /appointments` request**
```json
{
  "customerId": "c_123",
  "vehicleId": "v_456",
  "dealershipId": "d_1",
  "serviceTypeId": "st_oil",
  "desiredStart": "2025-02-01T09:00:00Z"
}
```

**Success `201`**
```json
{
  "appointmentId": "a_789",
  "status": "CONFIRMED",
  "technicianId": "t_2",
  "bayId": "b_3",
  "window": { "start": "2025-02-01T09:00:00Z", "end": "2025-02-01T09:30:00Z" }
}
```

**Failure responses**
| Code | Meaning |
|---|---|
| `400` | Malformed request / validation failure |
| `404` | Customer, vehicle, dealership, or service type not found |
| `409` | No qualified technician **or** no bay available for the window |
| `422` | Vehicle does not belong to customer, or time outside dealership hours |

---

## 5. Booking Algorithm (the heart of it)

```
POST /appointments:
  1. Validate payload (Zod). → 400 on failure
  2. Load service_type → compute window = [desiredStart, desiredStart + duration).
  3. Validate references: customer, vehicle (belongs to customer), dealership,
     window inside dealership hours. → 404 / 422
  4. candidates = AvailabilityService.find(dealership, requiredSkill, window)
       - qualified technicians (skill match, active) with no overlapping appt
       - active bays with no overlapping appt
       - rank pairs (prefer keeping large contiguous free blocks intact)
     if none → 409
  5. for (tech, bay) in candidates (best first):
        acquire Redis locks: lock:tech:{id} and lock:bay:{id}  (TTL ~5s)
        if not acquired → next candidate
        BEGIN TX
          re-check no overlap for tech & bay (SELECT ... FOR UPDATE window)
          INSERT appointment (status=CONFIRMED, during=window)
        COMMIT
        release locks
        on EXCLUDE violation (lost race) → ROLLBACK, release, next candidate
        on success → emit AppointmentConfirmed, return 201
  6. exhausted candidates → 409
```

Two safety layers, as designed in Part 1:
- **Redis locks** keep concurrent requests off the same resources cheaply (optimistic, fast path).
- **PostgreSQL `EXCLUDE`** is the authority — even if locks are bypassed or expire, the insert fails. Correctness never depends on application code alone.

---

## 6. Repository Layout

```
service-scheduler/
├── docker-compose.yml            # app + postgres + redis
├── Dockerfile
├── openapi.yaml                  # API contract (stubs the frontend)
├── README.md                     # build/run/test + AI Collaboration Narrative
├── prisma/
│   ├── schema.prisma
│   └── migrations/
│       └── 0001_init/            # includes btree_gist + EXCLUDE constraints
├── scripts/
│   ├── seed.ts                   # deterministic demo data
│   ├── demo.sh                   # cURL walkthrough of the happy path
│   └── race.sh                   # fires N concurrent identical bookings
├── src/
│   ├── main.ts
│   ├── app.module.ts
│   ├── common/
│   │   ├── logger.ts             # pino structured logging w/ trace id
│   │   ├── telemetry.ts          # OpenTelemetry bootstrap
│   │   └── metrics.ts            # Prometheus registry + /metrics
│   ├── catalog/                  # service types, durations, skills
│   ├── resources/                # technicians, bays, dealerships
│   ├── availability/
│   │   ├── availability.service.ts
│   │   └── availability.service.spec.ts
│   ├── booking/
│   │   ├── booking.controller.ts
│   │   ├── booking.service.ts    # orchestrator: lock → tx → insert
│   │   ├── locks.ts              # Redis lock acquire/release
│   │   ├── booking.service.spec.ts
│   │   └── booking.concurrency.spec.ts
│   └── db/
│       └── prisma.service.ts
└── test/
    ├── integration/
    │   ├── booking.e2e-spec.ts
    │   └── availability.e2e-spec.ts
    └── setup.ts                  # Testcontainers: real Postgres + Redis
```

---

## 7. Test Strategy

**Unit (fast, mocked deps)**
- Window computation from service duration (incl. DST / timezone edges).
- Availability filtering: skill match, active flag, dealership hours, overlap exclusion.
- Candidate ranking prefers least fragmentation.
- Validation: vehicle-belongs-to-customer, missing entities, out-of-hours.

**Integration (real Postgres + Redis via Testcontainers)**
- Happy path: `POST` → `201`, row persisted with all four associations, `during` correct.
- `409` when no bay free; `409` when no qualified technician; `422` out-of-hours.
- Cancel frees the resource → the same slot becomes bookable again.

**Concurrency (the headline test)**
- Fire **50 parallel identical** booking requests for the same slot/dealership where only one bay + one technician qualify.
- Assert: **exactly one** `201`, forty-nine `409`, and **exactly one** confirmed row in the DB.
- A second variant disables Redis locking to prove the **database constraint alone** still yields exactly one success — demonstrating defense in depth.

**Contract**
- Validate `openapi.yaml` and assert responses conform (schema-based response tests).

Target: core business logic (availability + booking) at high coverage; concurrency behavior explicitly asserted, not assumed.

---

## 8. Cross-Cutting: Building for the Future

| Quality | How it's addressed |
|---|---|
| **Scalability** | Stateless app (state in Postgres/Redis) → horizontal scale. Read-heavy availability can scale independently and use the Redis cache. |
| **Performance** | GiST index on `(resource, during)` makes overlap checks fast; availability results cached with short TTL; window math is O(1). |
| **Reliability** | DB constraint is the ultimate guard; idempotency key on `POST` prevents duplicate bookings on client retry; graceful `409/422` with machine-readable reason codes. |
| **Maintainability** | Clear module boundaries mirroring Part 1; DI for testability; OpenAPI as the living contract; migrations version the schema. |
| **Observability** | OTel traces span lock→tx→insert; Prometheus metrics for booking latency, rejection reasons, lock contention, and constraint-violation (race) rate; structured logs carry trace + rejection reason. |

**Idempotency detail:** `POST /appointments` accepts an `Idempotency-Key` header; a unique index on `(idempotency_key)` makes retries return the original result instead of creating a second appointment.

---

## 9. README Contents (planned)

The repository `README.md` will include:

1. **Overview** — what the service does, mapped to acceptance criteria.
2. **Prerequisites** — Docker, Node 20+.
3. **Build & run** — `docker compose up` (starts app + Postgres + Redis, runs migrations + seed).
4. **Try it** — `./scripts/demo.sh` (happy-path cURL) and `./scripts/race.sh` (concurrency demo).
5. **API** — link to `openapi.yaml`; example requests/responses.
6. **Test** — `npm test` (unit), `npm run test:e2e` (Testcontainers integration + concurrency).
7. **Observability** — where to see `/metrics`, how traces are exported, log format.
8. **AI Collaboration Narrative** — see §10.

---

## 10. AI Collaboration Narrative (planned content)

**High-level strategy for guiding the AI**
- Drove the AI from **explicit invariants**, not vague prompts — the single most important instruction was *"no two confirmed appointments may overlap on the same bay or technician, and this must survive concurrent requests."* Anchoring on the invariant kept every generated artifact pointed at the real risk.
- Worked **outside-in**: contract (OpenAPI) → data model → booking algorithm → tests, asking the AI to justify each boundary against Part 1's design so the code and the design document stayed consistent.

**Process for verifying and refining output**
- **Adversarial review of the concurrency mechanism.** I did not accept the first "check-then-insert" approach the AI proposed; I pushed it to identify the race window, which led to the Redis-lock + DB-`EXCLUDE` two-layer design. The DB constraint was verified against known PostgreSQL `EXCLUDE`/`btree_gist` semantics before acceptance.
- **Tests as the arbiter.** I required a failing concurrency test *first*, then had the AI make it pass — proving the guarantee empirically rather than trusting prose. I also asked for a variant with locking disabled to confirm the database alone is sufficient.
- **Edge-case interrogation.** Explicitly prompted for timezone/DST handling, vehicle-ownership validation, out-of-hours requests, and idempotent retries — cases the first draft omitted.

**Ensuring final quality**
- Every AI-generated block was reviewed for correctness and fit before merge; no suggestion was accepted on authority alone.
- Correctness-critical SQL was hand-verified; the rest was covered by the test suite (unit + integration + concurrency) so regressions surface automatically.
- The narrative distinguishes what the AI accelerated (breadth, scaffolding, test enumeration, docs) from what remained human-owned (the concurrency-safety decision and final acceptance).

---

## 11. Delivery Checklist

- [ ] Git repo with the layout in §6
- [ ] `README.md` with build/run/test + AI Collaboration Narrative
- [ ] `openapi.yaml` contract (frontend stub)
- [ ] `docker compose up` brings up app + Postgres + Redis with migrations + seed
- [ ] `scripts/demo.sh` (happy path) and `scripts/race.sh` (concurrency)
- [ ] Unit + integration + **concurrency** tests, all green
- [ ] `/metrics` endpoint + OTel tracing wired
