import { BadRequestException, type PipeTransform } from '@nestjs/common';
import { EntityIdSchema } from '@flowforge/contracts';
import type { ZodError, ZodType } from 'zod';

interface SanitizedValidationIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

function formatZodIssues(
  error: ZodError,
  pathPrefix: readonly (string | number)[] = [],
): SanitizedValidationIssue[] {
  return error.issues.map((issue) => ({
    path: [
      ...pathPrefix,
      ...issue.path.filter(
        (segment): segment is string | number =>
          typeof segment === 'string' || typeof segment === 'number',
      ),
    ],
    message: issue.message,
  }));
}

/**
 * Validates request JSON object payloads against a Zod schema and emits sanitized field issues on failure.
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
        issues: formatZodIssues(parsed.error),
      });
    }

    return parsed.data;
  }
}

/**
 * Validates HTTP query parameter objects against a strict Zod schema.
 */
export class ZodQueryValidationPipe<TOutput> implements PipeTransform<unknown, TOutput> {
  constructor(private readonly schema: ZodType<TOutput>) {}

  public transform(value: unknown): TOutput {
    const queryObject = value === undefined ? {} : value;
    if (typeof queryObject !== 'object' || queryObject === null || Array.isArray(queryObject)) {
      throw new BadRequestException({
        message: 'Query parameter validation failed.',
        issues: [{ path: [], message: 'Query parameters must form a key-value object.' }],
      });
    }

    const parsed = this.schema.safeParse(queryObject);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Query parameter validation failed.',
        issues: formatZodIssues(parsed.error),
      });
    }

    return parsed.data;
  }
}

/**
 * Validates a named URL path parameter against EntityIdSchema before reaching repository lookups.
 */
export class EntityIdParamPipe implements PipeTransform<unknown, string> {
  constructor(private readonly paramName: string) {}

  public transform(value: unknown): string {
    const parsed = EntityIdSchema.safeParse(value);
    if (!parsed.success) {
      throw new BadRequestException({
        message: `Invalid ${this.paramName} parameter.`,
        issues: formatZodIssues(parsed.error, [this.paramName]),
      });
    }

    return parsed.data;
  }
}
