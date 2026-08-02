# System Design Document — Unified Service Scheduler

**Version:** 1.0
**Domain:** Ownership
**Status:** Proposed

---

## 1. Overview

The Unified Service Scheduler replaces manual dealership booking with a system that lets a customer request a service appointment for a specific vehicle, service type, dealership, and desired time. Before confirming, the system verifies that **both** a qualified Technician and a Service Bay are free for the *entire* service duration, then persists a confirmed Appointment linking customer, vehicle, technician, and bay.

The central engineering challenge is **correctness under concurrency**: two customers must never be granted the same bay or technician for overlapping windows. The design therefore treats booking as a transactional, resource-locking operation rather than a simple insert.

---

## 2. Architecture Diagram

```mermaid
flowchart TB
    subgraph Client["Client Layer"]
        WEB["Web / Mobile Booking UI"]
        DMS["Dealer Management System (integration)"]
    end

    subgraph Edge["Edge"]
        GW["API Gateway<br/>(authn, rate limit, routing)"]
    end

    subgraph Services["Application Services"]
        BOOK["Booking Service<br/>(orchestrator)"]
        AVAIL["Availability Service<br/>(bay + technician search)"]
        CAT["Catalog Service<br/>(service types, durations, skills)"]
        RES["Resource Service<br/>(bays, technicians, working hours)"]
        NOTIF["Notification Service"]
    end

    subgraph Data["Data & Infrastructure"]
        PG[("PostgreSQL<br/>appointments, resources")]
        REDIS[("Redis<br/>locks + availability cache")]
        BUS{{"Event Bus<br/>(Kafka / SNS)"}}
    end

    subgraph Obs["Observability"]
        OTEL["OpenTelemetry Collector"]
        PROM["Prometheus / Grafana"]
        LOKI["Loki (logs)"]
        TEMPO["Tempo (traces)"]
    end

    WEB --> GW
    DMS --> GW
    GW --> BOOK
    BOOK --> AVAIL
    BOOK --> CAT
    AVAIL --> RES
    AVAIL --> REDIS
    BOOK --> REDIS
    BOOK --> PG
    RES --> PG
    BOOK --> BUS
    BUS --> NOTIF

    BOOK -.-> OTEL
    AVAIL -.-> OTEL
    RES -.-> OTEL
    OTEL --> PROM
    OTEL --> LOKI
    OTEL --> TEMPO
```

---

## 3. Component Roles

| Component | Role |
|---|---|
| **Booking UI / DMS integration** | Entry points for booking requests. The DMS path lets dealership staff book on a customer's behalf and keeps records in sync with existing systems. |
| **API Gateway** | Authentication, authorization, rate limiting, and request routing. Single ingress boundary. |
| **Booking Service** | Orchestrator. Owns the booking transaction, acquires resource locks, calls availability, writes the Appointment, and emits domain events. This is where correctness is enforced. |
| **Availability Service** | Given a service type, dealership, and window, returns qualified technicians and bays that are free for the full duration. Read-optimized; combines resource schedules with existing appointments. |
| **Catalog Service** | Source of truth for service types, their durations, and required technician skills. Durations feed the availability window calculation. |
| **Resource Service** | Manages bays and technicians: capabilities/skills, working hours, and maintenance downtime. |
| **Notification Service** | Sends confirmations/reminders asynchronously off the event bus. |
| **PostgreSQL** | System of record for appointments and resources. ACID transactions guarantee no double-booking. |
| **Redis** | Short-lived distributed locks (per bay / per technician) during the booking transaction, plus an availability read cache. |
| **Event Bus** | Decouples side effects (notifications, DMS sync, analytics) from the booking transaction. |

---

## 4. Data Flow — Booking a Confirmed Appointment

1. **Request** — Client submits `{customer, vehicle, serviceType, dealership, desiredTime}` through the gateway to the Booking Service.
2. **Resolve duration** — Booking Service fetches the service type from the Catalog to compute the required window `[start, start + duration)` and the required technician skill.
3. **Availability check** — Booking Service asks the Availability Service for a qualified technician **and** a bay both free for the entire window at that dealership. Candidates are ranked (e.g., least-idle-fragmentation).
4. **Lock** — Booking Service acquires short-lived Redis locks on the chosen `bay_id` and `technician_id` for that window to block concurrent bookers.
5. **Commit** — Inside a single PostgreSQL transaction, the service **re-verifies** availability (guarding against stale cache / lock gaps using an exclusion constraint), then inserts the Appointment record linking customer, vehicle, technician, and bay. The DB constraint is the final authority.
6. **Release & emit** — Locks are released; an `AppointmentConfirmed` event is published to the bus.
7. **Respond** — The confirmed Appointment is returned to the client. Notification Service consumes the event and sends confirmation independently.

If step 5 fails (constraint violation from a race), the service retries against the next-best candidate or returns a clear "no availability" response.

---

## 5. Preventing Double-Booking (Core Guarantee)

Two layers protect the invariant:

- **Optimistic outer layer** — Redis locks reduce contention so most concurrent requests pick different resources cheaply.
- **Authoritative inner layer** — A PostgreSQL `EXCLUDE` constraint using a `tstzrange` and GiST index makes overlapping intervals for the same bay or technician physically impossible to insert:

```sql
ALTER TABLE appointment
  ADD CONSTRAINT no_bay_overlap
  EXCLUDE USING gist (bay_id WITH =, during WITH &&),
  ADD CONSTRAINT no_tech_overlap
  EXCLUDE USING gist (technician_id WITH =, during WITH &&);
```

Even if caches, locks, or application logic fail, the database rejects a conflicting booking. Correctness never depends solely on application code.

---

## 6. Technology Choices & Justifications

| Concern | Choice | Justification |
|---|---|---|
| Language / runtime | **Java (Spring Boot)** or **TypeScript (NestJS)** | Strong typing, mature transaction support, large hiring pool for enterprise/dealer software. |
| Primary datastore | **PostgreSQL** | ACID transactions and native range/exclusion constraints solve the overlap problem elegantly — the decisive factor. |
| Locking & cache | **Redis** | Fast distributed locks and a natural place to cache availability reads. |
| Async messaging | **Kafka** (or **SNS/SQS** if on AWS) | Decouples notifications/DMS sync from the critical path; durable, replayable events. |
| API style | **REST/JSON** over the gateway; **gRPC** for internal service-to-service | REST for broad client/DMS compatibility; gRPC for low-latency internal calls. |
| Deployment | **Containers on Kubernetes** | Independent scaling of the read-heavy Availability Service vs. the write-heavy Booking Service. |
| Observability | **OpenTelemetry + Prometheus/Grafana + Loki + Tempo** | Open standard, no vendor lock-in, unified traces/metrics/logs. |

**Why services split this way:** Availability is read-heavy and latency-sensitive; Booking is write-heavy and correctness-sensitive. Separating them lets each scale and fail independently while keeping the transactional core small.

---

## 7. Observability Strategy

**Tracing** — Every request carries a trace ID from the gateway. The booking span tree shows Catalog lookup → Availability search → lock acquisition → DB commit → event publish, so latency in any hop is immediately visible. Propagated via OpenTelemetry context.

**Metrics** (Prometheus):
- *Business:* bookings confirmed, booking rejections by reason (`no_bay`, `no_technician`, `conflict`), average lead time.
- *Technical:* p50/p95/p99 booking latency, availability-search latency, lock contention rate, DB constraint-violation (race) rate, event-bus lag.
- SLOs, e.g. 99% of booking requests answered < 800 ms; availability search p95 < 200 ms.

**Logging** (structured JSON → Loki) — Each log line includes trace ID, customer/dealership IDs (privacy-scrubbed), chosen resources, and outcome. Constraint-violation retries are logged at `WARN` to track contention; failed bookings at `ERROR` with the rejection reason.

**Alerting** — Fire on rising rejection rate, lock-contention spikes, event-bus consumer lag, or SLO burn. A spike in DB constraint violations signals a caching/locking regression before customers notice.

---

## 8. How GenAI Assisted the Design Phase

GenAI (Claude) was used as a **design collaborator and reviewer**, not an author of record:

- **Requirement decomposition** — Turned the three core requirements into explicit invariants, most importantly surfacing *"no double-booking under concurrency"* as the central risk rather than treating booking as a naive insert.
- **Trade-off exploration** — Compared approaches to the overlap problem (application-level checks vs. pessimistic locking vs. database exclusion constraints) and steered toward the PostgreSQL `EXCLUDE`/`tstzrange` pattern as the authoritative safeguard.
- **Component boundary review** — Prompted the read-heavy Availability vs. write-heavy Booking split and challenged whether locking alone was sufficient (it wasn't — hence the DB constraint as backstop).
- **Observability checklist** — Generated the business/technical metric taxonomy and the rejection-reason breakdown that makes failures diagnosable.
- **Diagram drafting** — Produced the first Mermaid architecture diagram, then iterated on it.

**Human validation:** Every AI suggestion was reviewed for correctness and fit; the concurrency-safety mechanism in particular was verified against known PostgreSQL semantics before acceptance. GenAI accelerated breadth and surfaced edge cases early; final architectural decisions remained human-owned.
