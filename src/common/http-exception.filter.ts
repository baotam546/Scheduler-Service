import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { AppException, ErrorBody, ReasonCode } from './errors';

/**
 * Guarantees every failure leaves the service in the same JSON shape, with a
 * machine-readable `reason`. Unrecognised errors become a 500 with no internal
 * detail leaked to the caller — the stack goes to the log, not the response.
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const body = this.toBody(exception);

    if (body.statusCode >= 500) {
      this.logger.error(
        { path: request.url, method: request.method, reason: body.reason },
        exception instanceof Error ? exception.stack : String(exception),
      );
    } else {
      this.logger.warn(
        `${request.method} ${request.url} -> ${body.statusCode} ${body.reason}: ${body.message}`,
      );
    }

    response.status(body.statusCode).json({ ...body, path: request.url });
  }

  private toBody(exception: unknown): ErrorBody {
    if (exception instanceof AppException) {
      return exception.getResponse() as ErrorBody;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const res = exception.getResponse();
      const message =
        typeof res === 'string' ? res : ((res as { message?: string }).message ?? exception.message);
      return {
        statusCode: status,
        reason: status === HttpStatus.NOT_FOUND ? ReasonCode.NOT_FOUND : ReasonCode.BAD_REQUEST,
        message: Array.isArray(message) ? message.join('; ') : message,
      };
    }

    return {
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      reason: ReasonCode.INTERNAL_ERROR,
      message: 'Internal server error',
    };
  }
}
