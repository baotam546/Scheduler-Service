import { validateEnv } from './env';

describe('validateEnv', () => {
  const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/db' };

  it('applies defaults for optional settings', () => {
    const env = validateEnv(base);
    expect(env.PORT).toBe(3000);
    expect(env.LOCK_TTL_MS).toBe(5000);
    expect(env.BOOKING_LOCKS_ENABLED).toBe(true);
  });

  it('coerces BOOKING_LOCKS_ENABLED to a boolean', () => {
    expect(validateEnv({ ...base, BOOKING_LOCKS_ENABLED: 'false' }).BOOKING_LOCKS_ENABLED).toBe(
      false,
    );
  });

  it('rejects a configuration without a database url', () => {
    expect(() => validateEnv({})).toThrow(/DATABASE_URL/);
  });
});
