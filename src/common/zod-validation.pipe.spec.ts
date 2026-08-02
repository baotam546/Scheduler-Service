import { z } from 'zod';
import { ZodValidationPipe } from './zod-validation.pipe';
import { ReasonCode } from './errors';

const schema = z.object({
  customerId: z.string().min(1),
  desiredStart: z.string().datetime(),
});

describe('ZodValidationPipe', () => {
  const pipe = new ZodValidationPipe(schema);

  it('passes through valid input', () => {
    const input = { customerId: 'c_1', desiredStart: '2025-02-01T09:00:00Z' };
    expect(pipe.transform(input)).toEqual(input);
  });

  it('rejects invalid input with field-level detail', () => {
    try {
      pipe.transform({ customerId: '', desiredStart: 'not-a-date' });
      throw new Error('expected the pipe to throw');
    } catch (err) {
      const e = err as { reason: ReasonCode; details: { path: string }[] };
      expect(e.reason).toBe(ReasonCode.VALIDATION_FAILED);
      expect(e.details.map((d) => d.path).sort()).toEqual(['customerId', 'desiredStart']);
    }
  });
});
