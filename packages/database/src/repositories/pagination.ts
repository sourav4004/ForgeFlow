import { isValidEntityId, MAX_ENTITY_ID_LENGTH } from '../access/workspace-access.js';
import { ValidationFailedError } from '../errors/repository-errors.js';

export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;

export interface PaginationOptions {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface NormalizedPagination {
  readonly limit: number;
  readonly cursor: string | undefined;
}

export interface PaginatedResult<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

/**
 * Validates and normalizes cursor-based pagination options with explicit bounds.
 */
export function normalizePaginationOptions(options?: PaginationOptions): NormalizedPagination {
  if (options === undefined) {
    return {
      limit: DEFAULT_PAGE_LIMIT,
      cursor: undefined,
    };
  }

  if (typeof options !== 'object' || options === null) {
    throw new ValidationFailedError('Pagination options must be an object.');
  }

  const rawLimit = options.limit;
  let limit = DEFAULT_PAGE_LIMIT;

  if (rawLimit !== undefined) {
    if (
      typeof rawLimit !== 'number' ||
      !Number.isInteger(rawLimit) ||
      rawLimit < 1 ||
      rawLimit > MAX_PAGE_LIMIT
    ) {
      throw new ValidationFailedError('Invalid pagination limit.', [
        {
          path: ['limit'],
          message: `limit must be an integer between 1 and ${MAX_PAGE_LIMIT}.`,
        },
      ]);
    }
    limit = rawLimit;
  }

  const rawCursor = options.cursor;
  let cursor: string | undefined;

  if (rawCursor !== undefined) {
    if (!isValidEntityId(rawCursor)) {
      throw new ValidationFailedError('Invalid pagination cursor.', [
        {
          path: ['cursor'],
          message: `cursor must be a non-empty identifier up to ${MAX_ENTITY_ID_LENGTH} characters.`,
        },
      ]);
    }
    cursor = rawCursor;
  }

  return { limit, cursor };
}
