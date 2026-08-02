import { Injectable } from '@nestjs/common';
import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * The metric set is chosen to answer the questions this service will actually
 * be paged about:
 *
 *  - "Are customers being turned away?"      → rejections by reason
 *  - "Is the shop full, or are we broken?"   → NO_BAY vs SLOT_TAKEN split
 *  - "Is contention getting worse?"          → lock contention + race counters
 *  - "Did a caching/locking change regress?" → races caught by the DB constraint
 *
 * That last one is the important one. A rise in constraint-caught races means
 * the optimistic layers are letting more conflicts through to the database —
 * the earliest signal that a locking or cache change has gone wrong, visible
 * long before a customer notices anything.
 */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  readonly bookingsConfirmed = new Counter({
    name: 'scheduler_bookings_confirmed_total',
    help: 'Appointments successfully confirmed',
    labelNames: ['dealership_id'] as const,
    registers: [this.registry],
  });

  readonly bookingRejections = new Counter({
    name: 'scheduler_booking_rejections_total',
    help: 'Booking requests rejected, by machine-readable reason',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });

  readonly bookingDuration = new Histogram({
    name: 'scheduler_booking_duration_seconds',
    help: 'End-to-end booking latency',
    labelNames: ['outcome'] as const,
    // Tuned around the 800 ms SLO in the design document.
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.8, 1.5, 3],
    registers: [this.registry],
  });

  readonly availabilityDuration = new Histogram({
    name: 'scheduler_availability_search_duration_seconds',
    help: 'Availability search latency',
    labelNames: ['cache'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.5, 1],
    registers: [this.registry],
  });

  readonly lockContention = new Counter({
    name: 'scheduler_lock_contention_total',
    help: 'Candidate pairs skipped because their Redis lock was already held',
    registers: [this.registry],
  });

  readonly racesLost = new Counter({
    name: 'scheduler_races_lost_total',
    help: 'Booking attempts that lost a race, by the layer that caught it',
    labelNames: ['caught_by'] as const,
    registers: [this.registry],
  });

  readonly cacheEvents = new Counter({
    name: 'scheduler_availability_cache_events_total',
    help: 'Availability cache hits, misses and invalidations',
    labelNames: ['event'] as const,
    registers: [this.registry],
  });

  constructor() {
    collectDefaultMetrics({ register: this.registry });
  }

  scrape(): Promise<string> {
    return this.registry.metrics();
  }
}
