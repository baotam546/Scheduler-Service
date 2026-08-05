# Unified Service Scheduler — Backend

A dealership service-booking API. A customer requests an appointment for a vehicle, service type,
dealership and time; the service confirms it only if **both** a qualified technician and a service
bay are free for the *entire* service duration, then persists a record linking all four entities.

The hard part is not the booking — it is that **two customers must never be granted the same bay or
technician for overlapping windows, no matter how the requests interleave.** That guarantee is
where the engineering effort went, and it is demonstrated rather than asserted: see
[Proving the guarantee](#proving-the-guarantee).

---

## Acceptance criteria

| Criterion | Implementation | Proof |
|---|---|---|
| Request an appointment (vehicle, service, dealership, time) | `POST /appointments` validates the payload and every referenced entity | [booking.e2e-spec.ts](test/integration/booking.e2e-spec.ts) |
| Check real-time availability of bay **and** technician for the full duration | `GET /availability` plus a re-check inside the booking transaction | [availability.e2e-spec.ts](test/integration/availability.e2e-spec.ts), [window.spec.ts](src/availability/window.spec.ts) |
| Persist a confirmed appointment linking customer, vehicle, technician and bay | One transactional insert with foreign keys to all four | `persists a row linking customer, vehicle, technician and bay` |
| Never double-book | Redis locks **and** PostgreSQL `EXCLUDE USING gist` constraints | [concurrency.e2e-spec.ts](test/integration/concurrency.e2e-spec.ts) — 50 parallel identical requests → exactly one success |

---

## Quick start

**Prerequisites:** Docker, and Node 20+ if you want to run the tests outside containers.

```bash
docker compose up --build
```

That starts PostgreSQL, Redis and the API, applies migrations, and seeds deterministic demo data.
The API is on <http://localhost:3000>.

```bash
./scripts/demo.sh    # happy path + every rejection code, via cURL
./scripts/race.sh    # 50 concurrent identical bookings → exactly one wins
```

### Running without Docker

```bash
cp .env.example .env          # then point DATABASE_URL / REDIS_URL at your instances
npm install
npx prisma migrate deploy
npm run seed
npm run start:dev
```

---

## Proving the guarantee

Correctness here rests on three layers, deliberately redundant and in increasing order of
authority:

1. **Availability search** filters out resources that are already busy. Fast, but stale the instant
   it returns.
2. **Redis locks** stop concurrent requests choosing the same pair. Cheap, but expirable, optional,
   and useless if Redis is down.
3. **PostgreSQL `EXCLUDE` constraints** refuse the row. This is the guarantee; layers 1 and 2 only
   reduce how often we reach it.

```sql
ALTER TABLE appointment
  ADD CONSTRAINT no_bay_overlap
  EXCLUDE USING gist (bay_id WITH =, during WITH &&)
  WHERE (status = 'CONFIRMED');
```

`during` is a **stored generated column** — `tstzrange(start_at, end_at, '[)')`, computed by
PostgreSQL. The application physically cannot insert a range that disagrees with the timestamps it
reports to the client.

### What the tests actually establish

Firing 50 parallel identical requests at a dealership with one technician and one bay:

| | locks enabled | locks **disabled** |
|---|---|---|
| `201 Created` | 1 | 1 |
| `409 Conflict` | 49 | 49 |
| Confirmed rows in the database | 1 | 1 |

Turning the lock layer off changes nothing, which is the point.

But that alone does not prove *which* layer did the work — with locks off, the in-transaction
re-check still catches most races. That re-check is racy by construction: under `READ COMMITTED`,
two transactions can both count zero conflicts and both proceed. It reduces contention; it promises
nothing.

So a further suite goes underneath the application and fires concurrent raw `INSERT`s at the
database, with a negative control:

| | inserts that survived |
|---|---|
| With the `EXCLUDE` constraints | **1 of 20** |
| Constraints dropped | **20 of 20** |

The second row is the important one: it shows the assertions genuinely fail when the constraints are
removed, rather than passing for some incidental reason.

---

## API

Interactive documentation is served by the running app:

| URL | What |
|---|---|
| <http://localhost:3000/docs> | Swagger UI, with "Try it out" enabled |
| <http://localhost:3000/openapi.yaml> | The raw contract, for client codegen |

The spec is **read from [`openapi.yaml`](openapi.yaml) at startup, not generated from decorators**,
so the checked-in file stays the single source of truth — it is the artifact the client layer is
built against. If the file is absent the API still boots; only `/docs` disappears.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Liveness |
| `GET` | `/metrics` | Prometheus exposition |
| `GET` | `/docs` | Swagger UI |
| `GET` | `/dealerships/{id}/service-types` | Catalog with durations and required skills |
| `GET` | `/availability?dealershipId&serviceTypeId&start` | Free (technician, bay) pairs, best-first |
| `POST` | `/appointments` | Book — `201`, or `200` on idempotent replay |
| `GET` | `/appointments?dealershipId&date&technicianId&bayId&customerId&status` | List — the read model behind the UI's boards |
| `GET` | `/appointments/{id}` | Fetch |
| `DELETE` | `/appointments/{id}` | Cancel, freeing the resources |

Read-only reference data, used by the client layer to offer pickers instead of asking a human to
type `v_maria_civic` — which turns several `404`/`422` rejection paths into cases the UI cannot
reach. None of it participates in a booking:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/dealerships` | Every shop, with the hours a booking must fall inside |
| `GET` | `/dealerships/{id}/technicians` | Roster, including inactive (flagged, not hidden) |
| `GET` | `/dealerships/{id}/bays` | Bays, including inactive |
| `GET` | `/customers` | Customer directory |
| `GET` | `/customers/{id}/vehicles` | The vehicles a booking may legally reference |

`GET /appointments` takes `date` as a **local business day** resolved against the dealership's
timezone, so it requires `dealershipId` — a Chicago Monday and a UTC Monday start six hours apart,
which is enough to move an early appointment onto the wrong board. `from`/`to` accept absolute
instants for callers that already know the window they want. Rows carry the resolved names
alongside the IDs so a board renders without a fetch per row, and `CANCELLED` rows are excluded
unless `status` asks for them — they no longer hold a slot, so showing them would render freed
capacity as busy.

```bash
curl -X POST http://localhost:3000/appointments \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: order-4471' \
  -d '{
    "customerId": "c_maria",
    "vehicleId": "v_maria_civic",
    "dealershipId": "d_northside",
    "serviceTypeId": "st_oil",
    "desiredStart": "2025-02-03T15:00:00Z"
  }'
```

```json
{
  "appointmentId": "a_519d730d-…",
  "status": "CONFIRMED",
  "technicianId": "t_alice",
  "bayId": "b_north_1",
  "window": { "start": "2025-02-03T15:00:00.000Z", "end": "2025-02-03T15:30:00.000Z" }
}
```

Every failure carries a machine-readable `reason` so a client or DMS integration can branch without
parsing prose:

| Status | Reasons |
|---|---|
| `400` | `VALIDATION_FAILED` (with field-level detail) |
| `404` | `CUSTOMER_NOT_FOUND`, `VEHICLE_NOT_FOUND`, `DEALERSHIP_NOT_FOUND`, `SERVICE_TYPE_NOT_FOUND`, `APPOINTMENT_NOT_FOUND` |
| `409` | `NO_TECHNICIAN_AVAILABLE`, `NO_BAY_AVAILABLE`, `SLOT_TAKEN` |
| `422` | `VEHICLE_NOT_OWNED_BY_CUSTOMER`, `OUTSIDE_BUSINESS_HOURS`, `SERVICE_TYPE_WRONG_DEALERSHIP` |

`GET /availability` returns **`200` with `available: false`**, not a `409` — "nobody is free" is a
successful answer to the question the client asked. The `409` belongs on the write path.

### Idempotency

`POST /appointments` accepts an `Idempotency-Key` header. A retry carrying a key that already
produced an appointment returns **that original appointment** with `200` and
`Idempotent-Replay: true`, instead of creating a second one. A partial unique index enforces this
even when two retries race.

---

## Design decisions worth explaining

**Duration comes from the catalog, never the request.** A client supplies only `desiredStart`; the
window is derived as `[start, start + duration)`. A client cannot widen or shrink the slot it
occupies.

**Time is absolute; only presentation is local.** Duration is added to the UTC instant, then
rendered into the dealership's IANA zone to check opening hours. Adding minutes to a wall clock
instead would book a technician for the wrong real-world length across a DST transition — across US
spring-forward, a 60-minute service starting 01:30 correctly ends at 03:30 local while still being
60 real minutes. Asserted against the real tz database in [window.spec.ts](src/availability/window.spec.ts).

**Half-open windows.** `[09:00, 09:30)` and `[09:30, 10:00)` do not conflict. The application and
the database agree by construction, because the constraint operates on the same `'[)'` range.

**Cancellation frees the slot.** The exclusion constraints are partial — `WHERE (status =
'CONFIRMED')` — so a cancelled row stops blocking immediately while being retained for audit.
Without the predicate, a cancelled appointment would block its slot forever.

**Ranking prefers packing over spreading.** First-free-wins fragments the shop: three 30-minute jobs
in three bays leave three 30-minute holes and no room for a 90-minute brake job. A resource scores
higher when the requested window sits flush against work it already has. This is a preference only —
every ranked pair is a legal booking.

**Losing a race is control flow, not an error.** When the database refuses an insert, booking moves
to the next candidate pair rather than failing. Only an exhausted candidate list produces a `409`.

---

## Testing

```bash
npm test         # 129 unit tests, no external dependencies
npm run test:e2e # 48 integration tests against real Postgres + Redis (Testcontainers)
```

Integration tests run against **real** containers, not mocks. The guarantee under test is a
PostgreSQL feature; a fake would happily accept the double-bookings these tests exist to prevent,
and the suite would pass while the system was broken.

Coverage concentrates where the risk is: window arithmetic and DST edges, availability filtering and
ranking, lock acquisition and release semantics, the booking race loop, and the concurrency
behaviour itself.

---

## Observability

- **Traces** — OpenTelemetry auto-instrumentation spans availability search → lock acquire →
  `BEGIN` → `INSERT` → `COMMIT`. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to export; unset, it stays silent.
- **Logs** — structured JSON via pino, every line carrying `requestId` (and trace/span ids when
  tracing is on). An inbound `x-request-id` is honoured so a trace started at the gateway stays
  joined up. Customer email, phone and VIN are redacted.
- **Metrics** — `/metrics` in Prometheus format:

```
scheduler_bookings_confirmed_total{dealership_id}
scheduler_booking_rejections_total{reason}
scheduler_booking_duration_seconds{outcome}
scheduler_availability_search_duration_seconds{cache}
scheduler_lock_contention_total
scheduler_races_lost_total{caught_by}          ← the regression alarm
scheduler_availability_cache_events_total{event}
```

`scheduler_races_lost_total{caught_by}` is the one to alert on. A rise in constraint-caught races
means the optimistic layers are letting more conflicts through to the database — the earliest signal
that a locking or caching change has regressed, visible long before a customer notices.

---

## Configuration

See [`.env.example`](.env.example). Two flags exist for demonstration rather than deployment:

| Variable | Effect |
|---|---|
| `BOOKING_LOCKS_ENABLED=false` | Disables the Redis lock layer, so the database constraint is the only thing preventing double-booking. Used by the concurrency test. |
| `AVAILABILITY_CACHE_ENABLED=false` | Disables the availability read cache. |

### A note on the cache

The availability cache is safe by construction, not by luck: it can only stale the *candidate list*,
and every candidate is re-validated twice before becoming a row. The worst case is a booking falling
through to its next candidate — a double-booking is not reachable through it. Invalidation is a
per-dealership version counter (`INCR`, O(1)) rather than pattern deletion, which would need a
keyspace `SCAN` on every write.

**Known limitation:** invalidation is driven by writes *through the service*. An out-of-band write —
a DMS sync, an admin SQL correction — leaves the cache stale until the TTL (default 3s) expires.
Bookings made in that window are still correct; they may simply retry against a second candidate.

---

## Repository layout

```
├── openapi.yaml                     # API contract — the client-layer stub
├── docker-compose.yml               # app + postgres + redis, one command
├── prisma/
│   ├── schema.prisma
│   └── migrations/0001_init/        # btree_gist + the EXCLUDE constraints
├── scripts/
│   ├── seed.ts                      # deterministic demo data
│   ├── demo.sh                      # happy-path walkthrough
│   └── race.sh                      # concurrency demonstration
├── src/
│   ├── availability/                # window maths, ranking, search, cache
│   ├── booking/                     # orchestrator, Redis locks
│   ├── catalog/  resources/         # service types; technicians and bays
│   ├── common/                      # errors, validation, logging, telemetry
│   ├── db/  redis/  metrics/  health/
└── test/integration/                # Testcontainers e2e + concurrency
```

---

## AI Collaboration Narrative

### Strategy for guiding the AI

I drove the work from **explicit invariants rather than feature descriptions**. The instruction that
shaped everything was *"no two confirmed appointments may overlap on the same bay or technician, and
this must survive concurrent requests."* Anchoring on the invariant kept every generated artifact —
schema, algorithm, tests — pointed at the actual risk instead of at CRUD scaffolding.

Work proceeded **outside-in**: contract → data model → booking algorithm → tests, with each boundary
justified against the Part 1 design so the code and the design document could not drift apart. The
build was sliced into eight independently reviewable features, each committed only after it ran.

### Verifying and refining the output

**The concurrency mechanism was reviewed adversarially.** The first proposal was the obvious
check-then-insert. I rejected it and pushed the AI to name the exact race window between the check
and the insert, which produced the two-layer Redis-lock + database-`EXCLUDE` design. The SQL was then
verified against real PostgreSQL semantics — applied to a live PostgreSQL 16 and probed with eight
cases (overlap, adjacency, cancel-then-rebook, duplicate idempotency key, inverted window) — before
any application code was written on top of it.

**Tests were treated as the arbiter, and the tests themselves were distrusted.** Two findings came
out of that scepticism and are the most valuable results of the whole exercise:

1. *A concurrency test that was not concurrent.* An edit to the race script left only part of the
   pipeline backgrounded, so 50 "parallel" requests ran sequentially — and still reported a
   perfect-looking "1 success, 49 conflicts". The failure was only visible because the
   constraint-violation counter dropped to zero. A concurrency test that cannot fail is worse than no
   test, because it manufactures confidence.
2. *The headline claim did not survive its first honest check.* I dropped the exclusion constraints
   and re-ran the 50-way race through the application — and still got exactly one row, because the
   in-transaction re-check absorbed the contention. The application-level test could not attribute
   the guarantee to any particular layer. That prompted the constraint-isolation suite with its
   negative control (1/20 survive with constraints, 20/20 without), which is what actually
   establishes the claim this system is built on.

**Edge cases were interrogated explicitly** rather than waited for: DST transitions, timezone-versus-
server-zone confusion, services running past closing time, vehicle-ownership mismatches, concurrent
retries of the same idempotency key, and Redis being unavailable mid-booking. Several were absent
from the first draft.

### Ensuring quality

Every generated block was reviewed for correctness and fit before it was committed; nothing was
accepted on authority. Correctness-critical SQL was hand-verified against a live database. Each
feature was run — endpoints exercised with real requests against real containers — before being
called done, which is how the `dist/main.js` path bug (silent in tests, fatal in the container) and
the stale-cache behaviour were both caught.

The division of labour was clear: the AI accelerated **breadth** — scaffolding, test enumeration,
documentation, boilerplate — while the decisions that determine whether this system is correct
under load stayed human-owned, as did the final acceptance of every claim made above.
