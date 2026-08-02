import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Machine-readable rejection reasons.
 *
 * Clients (and the DMS integration) must be able to branch on *why* a booking
 * was refused without parsing prose: "no technician" is a retry-with-another-time
 * situation, "vehicle not owned" is a fix-your-request situation. These codes are
 * part of the API contract and are also the label dimension for the
 * booking-rejection metric.
 */
export enum ReasonCode {
  VALIDATION_FAILED = 'VALIDATION_FAILED',
  /** Framework-level 4xx that no domain code above claims (e.g. unknown route). */
  BAD_REQUEST = 'BAD_REQUEST',
  NOT_FOUND = 'NOT_FOUND',
  INTERNAL_ERROR = 'INTERNAL_ERROR',

  CUSTOMER_NOT_FOUND = 'CUSTOMER_NOT_FOUND',
  VEHICLE_NOT_FOUND = 'VEHICLE_NOT_FOUND',
  DEALERSHIP_NOT_FOUND = 'DEALERSHIP_NOT_FOUND',
  SERVICE_TYPE_NOT_FOUND = 'SERVICE_TYPE_NOT_FOUND',
  APPOINTMENT_NOT_FOUND = 'APPOINTMENT_NOT_FOUND',

  NO_TECHNICIAN_AVAILABLE = 'NO_TECHNICIAN_AVAILABLE',
  NO_BAY_AVAILABLE = 'NO_BAY_AVAILABLE',
  SLOT_TAKEN = 'SLOT_TAKEN',

  VEHICLE_NOT_OWNED_BY_CUSTOMER = 'VEHICLE_NOT_OWNED_BY_CUSTOMER',
  OUTSIDE_BUSINESS_HOURS = 'OUTSIDE_BUSINESS_HOURS',
  SERVICE_TYPE_WRONG_DEALERSHIP = 'SERVICE_TYPE_WRONG_DEALERSHIP',
}

export interface ErrorBody {
  statusCode: number;
  reason: ReasonCode;
  message: string;
  details?: unknown;
}

export class AppException extends HttpException {
  constructor(
    readonly reason: ReasonCode,
    status: HttpStatus,
    message: string,
    readonly details?: unknown,
  ) {
    super({ statusCode: status, reason, message, details } satisfies ErrorBody, status);
  }
}

export class NotFoundError extends AppException {
  constructor(reason: ReasonCode, message: string) {
    super(reason, HttpStatus.NOT_FOUND, message);
  }
}

/** 409 — the request is well-formed but the resources are gone. */
export class ConflictError extends AppException {
  constructor(reason: ReasonCode, message: string, details?: unknown) {
    super(reason, HttpStatus.CONFLICT, message, details);
  }
}

/** 422 — the request is well-formed but semantically inadmissible. */
export class UnprocessableError extends AppException {
  constructor(reason: ReasonCode, message: string, details?: unknown) {
    super(reason, HttpStatus.UNPROCESSABLE_ENTITY, message, details);
  }
}

export class ValidationError extends AppException {
  constructor(message: string, details?: unknown) {
    super(ReasonCode.VALIDATION_FAILED, HttpStatus.BAD_REQUEST, message, details);
  }
}
