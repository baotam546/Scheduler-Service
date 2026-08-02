import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

/** PostgreSQL error code raised when an EXCLUDE constraint rejects a row. */
export const EXCLUSION_VIOLATION = '23P01';

/** Constraint names from migration 0001_init. */
export const BAY_OVERLAP_CONSTRAINT = 'no_bay_overlap';
export const TECH_OVERLAP_CONSTRAINT = 'no_tech_overlap';
export const IDEMPOTENCY_CONSTRAINT = 'appointment_idempotency_key_key';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  async onModuleInit(): Promise<void> {
    await this.$connect();
    this.logger.log('connected to postgres');
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}

type PgErrorShape = { code?: string; constraint?: string; meta?: Record<string, unknown> };

/**
 * Prisma wraps driver errors, and the constraint name can arrive either on the
 * error itself or nested in `meta`. Booking's retry loop turns on knowing
 * *which* constraint fired, so the extraction is centralised and tested here
 * rather than pattern-matched at the call site.
 */
export function pgErrorInfo(error: unknown): { code?: string; constraint?: string } {
  if (typeof error !== 'object' || error === null) return {};
  const err = error as PgErrorShape;
  const meta = err.meta ?? {};
  const code = err.code ?? (typeof meta.code === 'string' ? meta.code : undefined);
  const constraintRaw =
    err.constraint ??
    (typeof meta.constraint === 'string' ? meta.constraint : undefined) ??
    (typeof meta.target === 'string' ? meta.target : undefined);
  const message = (error as { message?: string }).message ?? '';

  // Prisma's raw-query errors sometimes surface only the message text.
  const constraint =
    constraintRaw ??
    [BAY_OVERLAP_CONSTRAINT, TECH_OVERLAP_CONSTRAINT, IDEMPOTENCY_CONSTRAINT].find((c) =>
      message.includes(c),
    );

  return {
    code: code ?? (message.includes(EXCLUSION_VIOLATION) ? EXCLUSION_VIOLATION : undefined),
    constraint,
  };
}

export function isOverlapViolation(error: unknown): boolean {
  const { code, constraint } = pgErrorInfo(error);
  return (
    code === EXCLUSION_VIOLATION ||
    constraint === BAY_OVERLAP_CONSTRAINT ||
    constraint === TECH_OVERLAP_CONSTRAINT
  );
}
