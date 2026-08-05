import { z } from 'zod';

/**
 * Environment contract. Validated once at bootstrap so a misconfigured deploy
 * fails immediately and loudly rather than at the first request.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  LOCK_TTL_MS: z.coerce.number().int().positive().default(5000),
  BOOKING_LOCKS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  AVAILABILITY_CACHE_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  AVAILABILITY_CACHE_TTL_MS: z.coerce.number().int().positive().default(3000),
  /**
   * Comma-separated browser origins allowed to call the API, or `*` for any.
   *
   * Defaults to the Vite dev server rather than `*` so the permissive setting is
   * something a deployment opts into explicitly.
   */
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  OTEL_SERVICE_NAME: z.string().default('service-scheduler'),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

export function validateEnv(raw: Record<string, unknown>): Env {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration — ${issues}`);
  }
  return parsed.data;
}
