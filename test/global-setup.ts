import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, StartedRedisContainer } from '@testcontainers/redis';
import { execFileSync } from 'node:child_process';

/**
 * Starts a real PostgreSQL and a real Redis for the integration suite.
 *
 * Mocking the database here would defeat the purpose: the guarantee under test
 * is an `EXCLUDE USING gist` constraint, which only exists inside PostgreSQL.
 * A fake would happily accept the double-booking these tests are written to
 * prevent, and the suite would pass while the system was broken.
 *
 * Containers start once for the whole run and are shared by every suite; the
 * per-test helper truncates between cases instead of re-migrating.
 */
declare global {
  // eslint-disable-next-line no-var
  var __POSTGRES__: StartedPostgreSqlContainer | undefined;
  // eslint-disable-next-line no-var
  var __REDIS__: StartedRedisContainer | undefined;
}

export default async function globalSetup(): Promise<void> {
  const postgres = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('scheduler')
    .withUsername('scheduler')
    .withPassword('scheduler')
    .start();

  const redis = await new RedisContainer('redis:7-alpine').start();

  const databaseUrl = `${postgres.getConnectionUri()}?schema=public`;

  // Apply the real migration, including btree_gist and the exclusion
  // constraints — the same SQL that runs in production.
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'inherit',
  });

  process.env.DATABASE_URL = databaseUrl;
  process.env.REDIS_URL = redis.getConnectionUrl();

  globalThis.__POSTGRES__ = postgres;
  globalThis.__REDIS__ = redis;
}
