import { TimeWindow, overlaps } from './window';

/** Minimal shape the ranker needs from an appointment. */
export interface BookedInterval {
  technicianId: string;
  bayId: string;
  startAt: Date;
  endAt: Date;
}

export interface RankableResource {
  id: string;
  name: string;
}

export interface ScoredResource extends RankableResource {
  score: number;
  adjacentBookings: number;
  bookingsInScope: number;
}

const ADJACENCY_WEIGHT = 10;

/**
 * Ranks free resources so the scheduler packs work together instead of
 * scattering it.
 *
 * The cost of a naive "first free resource wins" policy is fragmentation: three
 * 30-minute bookings spread across three bays leave three 30-minute holes and no
 * room for a 90-minute brake job, even though the shop is only ⅓ booked. So a
 * resource scores higher when the requested window sits flush against work it is
 * already committed to (no new hole is created), and higher again when it is
 * already the busy one (leaving its quieter peers as unbroken free blocks).
 *
 * This is a preference, never a correctness rule — every ranked pair is a legal
 * booking, and the ordering only decides which is attempted first.
 */
export function scoreResource(
  resource: RankableResource,
  bookings: BookedInterval[],
  window: TimeWindow,
): ScoredResource {
  let adjacentBookings = 0;

  for (const booking of bookings) {
    if (booking.endAt.getTime() === window.start.getTime()) adjacentBookings++;
    if (booking.startAt.getTime() === window.end.getTime()) adjacentBookings++;
  }

  return {
    ...resource,
    adjacentBookings,
    bookingsInScope: bookings.length,
    score: adjacentBookings * ADJACENCY_WEIGHT + bookings.length,
  };
}

/** Descending by score, then by id so the ordering is deterministic and testable. */
export function rankResources<T extends RankableResource>(
  resources: T[],
  bookingsFor: (resource: T) => BookedInterval[],
  window: TimeWindow,
): ScoredResource[] {
  return resources
    .map((resource) => scoreResource(resource, bookingsFor(resource), window))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

export function isFree(bookings: BookedInterval[], window: TimeWindow): boolean {
  return !bookings.some((b) => overlaps({ start: b.startAt, end: b.endAt }, window));
}

export interface CandidatePair {
  technicianId: string;
  technicianName: string;
  bayId: string;
  bayName: string;
  score: number;
}

/**
 * Cartesian product of free technicians and free bays, best-first.
 *
 * Every pair is returned rather than only the winner: booking walks the list and
 * falls through to the next pair when it loses a race, so a busy shop still
 * confirms on the first attempt that survives the database constraint.
 */
export function buildCandidatePairs(
  technicians: ScoredResource[],
  bays: ScoredResource[],
): CandidatePair[] {
  const pairs: CandidatePair[] = [];

  for (const technician of technicians) {
    for (const bay of bays) {
      pairs.push({
        technicianId: technician.id,
        technicianName: technician.name,
        bayId: bay.id,
        bayName: bay.name,
        score: technician.score + bay.score,
      });
    }
  }

  return pairs.sort(
    (a, b) =>
      b.score - a.score ||
      a.technicianId.localeCompare(b.technicianId) ||
      a.bayId.localeCompare(b.bayId),
  );
}
