import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import {
  AccessDeniedError,
  ConflictError,
  RepositoryError,
  ResourceNotFoundError,
  ValidationFailedError,
  WorkflowRuntimeUnsupportedError,
} from '@flowforge/database';
import type { Response } from 'express';

export interface SanitizedHttpErrorBody {
  readonly statusCode: number;
  readonly error: string;
  readonly code?: string;
  readonly message: string;
  readonly issues?: readonly {
    readonly code?: string;
    readonly path: readonly (string | number)[];
    readonly message: string;
  }[];
}

function statusNameForCode(status: number): string {
  switch (status) {
    case HttpStatus.BAD_REQUEST:
      return 'Bad Request';
    case HttpStatus.UNAUTHORIZED:
      return 'Unauthorized';
    case HttpStatus.FORBIDDEN:
      return 'Forbidden';
    case HttpStatus.NOT_FOUND:
      return 'Not Found';
    case HttpStatus.CONFLICT:
      return 'Conflict';
    case HttpStatus.PAYLOAD_TOO_LARGE:
      return 'Payload Too Large';
    case HttpStatus.UNPROCESSABLE_ENTITY:
      return 'Unprocessable Entity';
    case HttpStatus.TOO_MANY_REQUESTS:
      return 'Too Many Requests';
    case HttpStatus.SERVICE_UNAVAILABLE:
      return 'Service Unavailable';
    default:
      return 'Internal Server Error';
  }
}

/**
 * Maps Nest HTTP and `@flowforge/database` domain exceptions into consistent, sanitized JSON error responses.
 * Never exposes stack traces, SQL strings, connection URLs, password hashes, or tokens.
 */
@Catch()
export class SanitizedHttpExceptionFilter implements ExceptionFilter {
  public catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const rawResponse = exception.getResponse();

      let message = exception.message || statusNameForCode(status);
      let code: string | undefined;
      let issues: SanitizedHttpErrorBody['issues'];

      if (typeof rawResponse === 'string') {
        message = rawResponse;
      } else if (typeof rawResponse === 'object' && rawResponse !== null) {
        const record = rawResponse as Record<string, unknown>;
        if (typeof record['message'] === 'string') {
          message = record['message'];
        } else if (Array.isArray(record['message']) && typeof record['message'][0] === 'string') {
          message = record['message'][0];
        }
        if (typeof record['code'] === 'string' && record['code'].length > 0) {
          code = record['code'];
        }
        if (Array.isArray(record['issues'])) {
          issues = record['issues'] as SanitizedHttpErrorBody['issues'];
        }
      }

      const body: SanitizedHttpErrorBody = {
        statusCode: status,
        error: statusNameForCode(status),
        ...(code ? { code } : {}),
        message,
        ...(issues ? { issues } : {}),
      };
      response.status(status).json(body);
      return;
    }

    if (exception instanceof RepositoryError) {
      let status = HttpStatus.INTERNAL_SERVER_ERROR;
      let code: string | undefined;
      let issues: SanitizedHttpErrorBody['issues'];

      if (exception instanceof WorkflowRuntimeUnsupportedError) {
        status = HttpStatus.UNPROCESSABLE_ENTITY;
        code = exception.code;
        if (exception.issues.length > 0) {
          issues = exception.issues;
        }
      } else if (exception instanceof ConflictError) {
        status = HttpStatus.CONFLICT;
      } else if (exception instanceof ValidationFailedError) {
        status = HttpStatus.BAD_REQUEST;
        if (exception.issues.length > 0) {
          issues = exception.issues;
        }
      } else if (exception instanceof AccessDeniedError) {
        status = HttpStatus.FORBIDDEN;
      } else if (exception instanceof ResourceNotFoundError) {
        status = HttpStatus.NOT_FOUND;
      }

      const body: SanitizedHttpErrorBody = {
        statusCode: status,
        error: statusNameForCode(status),
        ...(code ? { code } : {}),
        message: exception.message,
        ...(issues ? { issues } : {}),
      };
      response.status(status).json(body);
      return;
    }

    if (isBodyParserError(exception, 'entity.parse.failed', HttpStatus.BAD_REQUEST)) {
      const body: SanitizedHttpErrorBody = {
        statusCode: HttpStatus.BAD_REQUEST,
        error: statusNameForCode(HttpStatus.BAD_REQUEST),
        message: 'Malformed JSON request body.',
      };
      response.status(HttpStatus.BAD_REQUEST).json(body);
      return;
    }

    if (
      isBodyParserError(exception, 'entity.too.large', HttpStatus.PAYLOAD_TOO_LARGE) ||
      hasErrorCode(exception, 'LIMIT_FILE_SIZE')
    ) {
      const body: SanitizedHttpErrorBody = {
        statusCode: HttpStatus.PAYLOAD_TOO_LARGE,
        error: statusNameForCode(HttpStatus.PAYLOAD_TOO_LARGE),
        message: 'Request payload exceeds maximum allowed size.',
      };
      response.status(HttpStatus.PAYLOAD_TOO_LARGE).json(body);
      return;
    }

    const fallback: SanitizedHttpErrorBody = {
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      error: 'Internal Server Error',
      message: 'An unexpected internal error occurred.',
    };
    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json(fallback);
  }
}

function isBodyParserError(
  exception: unknown,
  expectedType: string,
  expectedStatus: number,
): boolean {
  if (typeof exception !== 'object' || exception === null) {
    return false;
  }
  const record = exception as { readonly type?: unknown; readonly status?: unknown };
  return record.type === expectedType || record.status === expectedStatus;
}

function hasErrorCode(exception: unknown, expectedCode: string): boolean {
  if (typeof exception !== 'object' || exception === null) {
    return false;
  }
  return (exception as { readonly code?: unknown }).code === expectedCode;
}
