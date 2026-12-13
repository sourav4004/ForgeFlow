import { z } from 'zod';
import { containsControlCharacters } from '../common/string-guards.js';

export const ENTITY_ID_MAX_LENGTH = 128;
export const DEFAULT_API_PAGE_LIMIT = 20;
export const MAX_API_PAGE_LIMIT = 100;

export type ContractJsonPrimitive = string | number | boolean | null;
export type ContractJsonObject = { readonly [key: string]: ContractJsonValue | undefined };
export type ContractJsonArray = readonly ContractJsonValue[];
export type ContractJsonValue = ContractJsonPrimitive | ContractJsonObject | ContractJsonArray;

export interface PaginatedResponseDto<TItem> {
  readonly items: readonly TItem[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

/**
 * Safe resource identifier schema for URL path and cursor parameters.
 * Rejects control characters, leading/trailing whitespace, slashes, and path delimiters
 * without silently rewriting caller input.
 */
export const EntityIdSchema = z
  .string()
  .min(1, 'Identifier must not be empty.')
  .max(ENTITY_ID_MAX_LENGTH, `Identifier must not exceed ${ENTITY_ID_MAX_LENGTH} characters.`)
  .refine((value) => !containsControlCharacters(value), {
    message: 'Identifier must not contain ASCII control characters.',
  })
  .refine((value) => !/[/?#\\\s]/.test(value), {
    message: 'Identifier must not contain whitespace or URL path delimiter characters.',
  });

const POSITIVE_INTEGER_STRING_PATTERN = /^[0-9]+$/;

/**
 * Strict pagination limit parser that accepts positive integers in [1, 100]
 * from JSON numbers or integer query strings without permissive JS number coercion.
 */
export const PaginationLimitQuerySchema = z.unknown().transform((raw, ctx): number => {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 1 || raw > MAX_API_PAGE_LIMIT) {
      ctx.addIssue({
        code: 'custom',
        message: `limit must be an integer between 1 and ${MAX_API_PAGE_LIMIT}.`,
      });
      return z.NEVER;
    }
    return raw;
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!POSITIVE_INTEGER_STRING_PATTERN.test(trimmed)) {
      ctx.addIssue({
        code: 'custom',
        message: `limit must be an integer between 1 and ${MAX_API_PAGE_LIMIT}.`,
      });
      return z.NEVER;
    }

    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_API_PAGE_LIMIT) {
      ctx.addIssue({
        code: 'custom',
        message: `limit must be an integer between 1 and ${MAX_API_PAGE_LIMIT}.`,
      });
      return z.NEVER;
    }
    return parsed;
  }

  ctx.addIssue({
    code: 'custom',
    message: `limit must be an integer between 1 and ${MAX_API_PAGE_LIMIT}.`,
  });
  return z.NEVER;
});

export const CursorPaginationQuerySchema = z
  .object({
    limit: PaginationLimitQuerySchema.optional(),
    cursor: EntityIdSchema.optional(),
  })
  .strict();

export type CursorPaginationQueryDto = z.infer<typeof CursorPaginationQuerySchema>;
