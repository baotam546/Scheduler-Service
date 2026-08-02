import { LoggerService } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { trace } from '@opentelemetry/api';
import pino from 'pino';

export interface RequestContext {
  requestId: string;
}

/**
 * Carries the request id through the async call stack so every log line written
 * while handling a request can be correlated without threading a logger
 * argument through every service method.
 */
export const requestContext = new AsyncLocalStorage<RequestContext>();

export const rootLogger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: process.env.OTEL_SERVICE_NAME ?? 'service-scheduler' },
  formatters: {
    level: (label) => ({ level: label }),
  },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    // A booking payload carries customer contact details; they have no business
    // in a log aggregator.
    paths: ['req.headers.authorization', '*.email', '*.phone', '*.vin'],
    censor: '[redacted]',
  },
});

/** Correlation fields attached to every line: OTel ids when tracing is on, request id always. */
function correlation(): Record<string, string> {
  const fields: Record<string, string> = {};

  const span = trace.getActiveSpan();
  if (span) {
    const ctx = span.spanContext();
    fields.traceId = ctx.traceId;
    fields.spanId = ctx.spanId;
  }

  const store = requestContext.getStore();
  if (store) fields.requestId = store.requestId;

  return fields;
}

/**
 * Adapts pino to Nest's LoggerService so framework logs and application logs
 * land in one structured stream instead of two differently-shaped ones.
 */
export class PinoLoggerService implements LoggerService {
  log(message: unknown, context?: string): void {
    rootLogger.info({ ...correlation(), context }, String(message));
  }

  error(message: unknown, stack?: string, context?: string): void {
    rootLogger.error({ ...correlation(), context, stack }, String(message));
  }

  warn(message: unknown, context?: string): void {
    rootLogger.warn({ ...correlation(), context }, String(message));
  }

  debug(message: unknown, context?: string): void {
    rootLogger.debug({ ...correlation(), context }, String(message));
  }

  verbose(message: unknown, context?: string): void {
    rootLogger.trace({ ...correlation(), context }, String(message));
  }
}
