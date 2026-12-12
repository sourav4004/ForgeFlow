import { BadRequestException, type PipeTransform } from '@nestjs/common';
import type { ZodType } from 'zod';

/**
 * Validates request payloads against a Zod schema and emits sanitized field issues on failure.
 * Never echoes raw credential values (e.g., plaintext passwords) back to callers.
 */
export class ZodValidationPipe<TOutput> implements PipeTransform<unknown, TOutput> {
  constructor(private readonly schema: ZodType<TOutput>) {}

  public transform(value: unknown): TOutput {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new BadRequestException({
        message: 'Request payload validation failed.',
        issues: [{ path: [], message: 'Request body must be a JSON object.' }],
      });
    }

    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Request payload validation failed.',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.filter(
            (segment): segment is string | number =>
              typeof segment === 'string' || typeof segment === 'number',
          ),
          message: issue.message,
        })),
      });
    }

    return parsed.data;
  }
}
