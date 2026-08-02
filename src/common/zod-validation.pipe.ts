import { PipeTransform } from '@nestjs/common';
import { ZodSchema } from 'zod';
import { ValidationError } from './errors';

/**
 * Rejects malformed input at the edge with a 400 carrying field-level detail,
 * so no handler downstream has to defend against a missing or mistyped field.
 */
export class ZodValidationPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodSchema<T>) {}

  transform(value: unknown): T {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw new ValidationError(
        'Request failed validation',
        result.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      );
    }
    return result.data;
  }
}
