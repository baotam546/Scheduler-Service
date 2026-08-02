import {
  BookedInterval,
  buildCandidatePairs,
  isFree,
  rankResources,
  scoreResource,
} from './ranking';

const WINDOW = { start: new Date('2025-02-01T09:00:00Z'), end: new Date('2025-02-01T09:30:00Z') };

function booking(start: string, end: string, ids = { technicianId: 't', bayId: 'b' }): BookedInterval {
  return { ...ids, startAt: new Date(start), endAt: new Date(end) };
}

describe('isFree', () => {
  it('is true with no bookings', () => {
    expect(isFree([], WINDOW)).toBe(true);
  });

  it('is true when a booking ends exactly when the window starts', () => {
    expect(isFree([booking('2025-02-01T08:30:00Z', '2025-02-01T09:00:00Z')], WINDOW)).toBe(true);
  });

  it('is true when a booking starts exactly when the window ends', () => {
    expect(isFree([booking('2025-02-01T09:30:00Z', '2025-02-01T10:00:00Z')], WINDOW)).toBe(true);
  });

  it('is false for a one-minute overlap', () => {
    expect(isFree([booking('2025-02-01T09:29:00Z', '2025-02-01T10:00:00Z')], WINDOW)).toBe(false);
  });

  it('is false when any booking in the list conflicts', () => {
    expect(
      isFree(
        [
          booking('2025-02-01T07:00:00Z', '2025-02-01T08:00:00Z'),
          booking('2025-02-01T09:15:00Z', '2025-02-01T09:45:00Z'),
        ],
        WINDOW,
      ),
    ).toBe(false);
  });
});

describe('scoreResource', () => {
  const resource = { id: 'b_1', name: 'Bay 1' };

  it('scores an idle resource zero', () => {
    expect(scoreResource(resource, [], WINDOW)).toMatchObject({
      score: 0,
      adjacentBookings: 0,
      bookingsInScope: 0,
    });
  });

  it('rewards a booking flush against the start of the window', () => {
    const scored = scoreResource(
      resource,
      [booking('2025-02-01T08:30:00Z', '2025-02-01T09:00:00Z')],
      WINDOW,
    );
    expect(scored.adjacentBookings).toBe(1);
    expect(scored.score).toBe(11); // 1 adjacency * 10 + 1 booking in scope
  });

  it('rewards filling a gap between two bookings most of all', () => {
    const scored = scoreResource(
      resource,
      [
        booking('2025-02-01T08:30:00Z', '2025-02-01T09:00:00Z'),
        booking('2025-02-01T09:30:00Z', '2025-02-01T10:00:00Z'),
      ],
      WINDOW,
    );
    expect(scored.adjacentBookings).toBe(2);
    expect(scored.score).toBe(22);
  });

  it('gives a non-adjacent busy resource only its occupancy score', () => {
    const scored = scoreResource(
      resource,
      [booking('2025-02-01T14:00:00Z', '2025-02-01T15:00:00Z')],
      WINDOW,
    );
    expect(scored.adjacentBookings).toBe(0);
    expect(scored.score).toBe(1);
  });
});

describe('rankResources', () => {
  it('puts the least-fragmenting resource first and leaves idle bays untouched', () => {
    const bays = [
      { id: 'b_idle', name: 'Idle' },
      { id: 'b_adjacent', name: 'Adjacent' },
      { id: 'b_busy_elsewhere', name: 'Busy elsewhere' },
    ];
    const bookings: Record<string, BookedInterval[]> = {
      b_idle: [],
      b_adjacent: [booking('2025-02-01T08:30:00Z', '2025-02-01T09:00:00Z')],
      b_busy_elsewhere: [booking('2025-02-01T14:00:00Z', '2025-02-01T15:00:00Z')],
    };

    const ranked = rankResources(bays, (b) => bookings[b.id], WINDOW);

    expect(ranked.map((r) => r.id)).toEqual(['b_adjacent', 'b_busy_elsewhere', 'b_idle']);
  });

  it('breaks ties deterministically by id', () => {
    const bays = [
      { id: 'b_2', name: 'Two' },
      { id: 'b_1', name: 'One' },
      { id: 'b_3', name: 'Three' },
    ];
    const ranked = rankResources(bays, () => [], WINDOW);
    expect(ranked.map((r) => r.id)).toEqual(['b_1', 'b_2', 'b_3']);
  });
});

describe('buildCandidatePairs', () => {
  const scored = (id: string, score: number) => ({
    id,
    name: id,
    score,
    adjacentBookings: 0,
    bookingsInScope: 0,
  });

  it('returns every technician/bay combination', () => {
    const pairs = buildCandidatePairs(
      [scored('t_1', 0), scored('t_2', 0)],
      [scored('b_1', 0), scored('b_2', 0)],
    );
    expect(pairs).toHaveLength(4);
  });

  it('orders by combined score, best first', () => {
    const pairs = buildCandidatePairs(
      [scored('t_low', 1), scored('t_high', 20)],
      [scored('b_low', 2), scored('b_high', 10)],
    );

    expect(pairs.map((p) => `${p.technicianId}/${p.bayId}`)).toEqual([
      't_high/b_high',
      't_high/b_low',
      't_low/b_high',
      't_low/b_low',
    ]);
    expect(pairs[0].score).toBe(30);
  });

  it('is empty when either side has no free resource', () => {
    expect(buildCandidatePairs([], [scored('b_1', 0)])).toEqual([]);
    expect(buildCandidatePairs([scored('t_1', 0)], [])).toEqual([]);
  });
});
