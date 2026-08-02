import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { requestContext, rootLogger } from './logger';

/**
 * Establishes the per-request correlation id and emits one access log line per
 * completed request. An inbound `x-request-id` is honoured so a trace started at
 * the API gateway or in the DMS integration stays joined up across hops.
 */
@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const inbound = req.header('x-request-id');
    const requestId = inbound && inbound.length <= 200 ? inbound : randomUUID();
    res.setHeader('x-request-id', requestId);

    const startedAt = process.hrtime.bigint();

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      rootLogger.info(
        {
          requestId,
          method: req.method,
          path: req.originalUrl,
          status: res.statusCode,
          durationMs: Number(durationMs.toFixed(2)),
        },
        'request completed',
      );
    });

    requestContext.run({ requestId }, () => next());
  }
}
