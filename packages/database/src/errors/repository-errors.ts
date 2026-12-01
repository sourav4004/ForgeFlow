import { Prisma } from '../client.js';

export type RepositoryErrorCode =
  'ACCESS_DENIED' | 'RESOURCE_NOT_FOUND' | 'VALIDATION_FAILED' | 'CONFLICT';

export interface RepositoryValidationIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

/**
 * Base typed domain error emitted by FlowForge persistence repositories.
 * Never exposes database connection strings, SQL statements, or internal stack traces in public fields.
 */
export class RepositoryError extends Error {
  public readonly code: RepositoryErrorCode;

  constructor(code: RepositoryErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class AccessDeniedError extends RepositoryError {
  constructor(message = 'Access denied.', options?: ErrorOptions) {
    super('ACCESS_DENIED', message, options);
  }
}

export class ResourceNotFoundError extends RepositoryError {
  constructor(message = 'Resource not found.', options?: ErrorOptions) {
    super('RESOURCE_NOT_FOUND', message, options);
  }
}

export class ValidationFailedError extends RepositoryError {
  public readonly issues: readonly RepositoryValidationIssue[];

  constructor(
    message = 'Validation failed.',
    issues: readonly RepositoryValidationIssue[] = [],
    options?: ErrorOptions,
  ) {
    super('VALIDATION_FAILED', message, options);
    this.issues = issues;
  }
}

export class ConflictError extends RepositoryError {
  constructor(message = 'Resource conflict.', options?: ErrorOptions) {
    super('CONFLICT', message, options);
  }
}

export interface PrismaErrorMappingContext {
  readonly conflictMessage?: string;
  readonly notFoundMessage?: string;
}

/**
 * Classifies known Prisma domain constraint failures into typed RepositoryError instances
 * without exposing connection URIs, SQL fragments, or driver internals.
 *
 * Real infrastructure errors (connection failures, timeouts, pool exhaustion) are preserved
 * rather than being disguised as ResourceNotFoundError.
 */
export function mapPrismaRepositoryError(
  error: unknown,
  context: PrismaErrorMappingContext = {},
): unknown {
  if (error instanceof RepositoryError) {
    return error;
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      return new ConflictError(context.conflictMessage ?? 'A conflicting record already exists.', {
        cause: error,
      });
    }

    if (error.code === 'P2025') {
      return new ResourceNotFoundError(
        context.notFoundMessage ?? 'The requested resource was not found.',
        { cause: error },
      );
    }
  }

  return error;
}
