import {
  BAY_OVERLAP_CONSTRAINT,
  EXCLUSION_VIOLATION,
  TECH_OVERLAP_CONSTRAINT,
  isOverlapViolation,
  pgErrorInfo,
} from './prisma.service';

describe('pgErrorInfo', () => {
  it('reads code and constraint from a driver error', () => {
    expect(pgErrorInfo({ code: EXCLUSION_VIOLATION, constraint: BAY_OVERLAP_CONSTRAINT })).toEqual({
      code: EXCLUSION_VIOLATION,
      constraint: BAY_OVERLAP_CONSTRAINT,
    });
  });

  it('reads them from a Prisma meta payload', () => {
    expect(
      pgErrorInfo({ meta: { code: EXCLUSION_VIOLATION, constraint: TECH_OVERLAP_CONSTRAINT } }),
    ).toEqual({ code: EXCLUSION_VIOLATION, constraint: TECH_OVERLAP_CONSTRAINT });
  });

  it('falls back to the message when only text is available', () => {
    const info = pgErrorInfo(
      new Error(
        'conflicting key value violates exclusion constraint "no_tech_overlap" (code 23P01)',
      ),
    );
    expect(info.constraint).toBe(TECH_OVERLAP_CONSTRAINT);
    expect(info.code).toBe(EXCLUSION_VIOLATION);
  });

  it('returns nothing useful for non-errors', () => {
    expect(pgErrorInfo(null)).toEqual({});
    expect(pgErrorInfo('boom')).toEqual({});
  });
});

describe('isOverlapViolation', () => {
  it('recognises both overlap constraints', () => {
    expect(isOverlapViolation({ constraint: BAY_OVERLAP_CONSTRAINT })).toBe(true);
    expect(isOverlapViolation({ constraint: TECH_OVERLAP_CONSTRAINT })).toBe(true);
    expect(isOverlapViolation({ code: EXCLUSION_VIOLATION })).toBe(true);
  });

  it('ignores unrelated failures', () => {
    expect(isOverlapViolation({ code: '23505', constraint: 'customer_email_key' })).toBe(false);
    expect(isOverlapViolation(new Error('connection reset'))).toBe(false);
  });
});
