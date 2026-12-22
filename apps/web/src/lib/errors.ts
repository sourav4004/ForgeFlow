export interface ApiValidationIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

/**
 * Typed client error produced for non-2xx HTTP responses or network failures from `@flowforge/api`.
 */
export class ApiClientError extends Error {
  public readonly statusCode: number;
  public readonly error: string;
  public readonly code?: string | undefined;
  public readonly issues: readonly ApiValidationIssue[];

  constructor(
    statusCode: number,
    error: string,
    message: string,
    issues: readonly ApiValidationIssue[] = [],
    code?: string,
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.statusCode = statusCode;
    this.error = error;
    this.code = code;
    this.issues = issues;
  }
}

/**
 * Prevents open redirects by accepting only same-origin relative paths starting with single `/`.
 */
export function normalizeSafeRedirectPath(
  rawNext: string | null | undefined,
  fallback = '/app',
): string {
  if (!rawNext || typeof rawNext !== 'string') {
    return fallback;
  }
  const trimmed = rawNext.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return fallback;
  }
  if (trimmed.startsWith('/login') || trimmed.startsWith('/register')) {
    return fallback;
  }
  return trimmed;
}

export function extractErrorMessage(error: unknown, fallback = 'Something went wrong.'): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}

export function extractErrorIssues(error: unknown): readonly ApiValidationIssue[] {
  if (error instanceof ApiClientError) {
    return error.issues;
  }
  return [];
}
