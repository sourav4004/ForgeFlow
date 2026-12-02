import { APPROVAL_TIMEOUT_MINUTES_MAX, APPROVAL_TIMEOUT_MINUTES_MIN } from '@flowforge/contracts';
import { ApprovalStatus, Prisma } from '../client.js';
import { ValidationFailedError } from '../errors/repository-errors.js';
import {
  parseBoundedOptionalJsonValue,
  type ParsedExecutionJsonInput,
} from '../execution/execution-validation.js';
import {
  MAX_APPROVAL_ACTION_METADATA_BYTES,
  MAX_APPROVAL_ACTION_METADATA_DEPTH,
  MAX_APPROVAL_PROMPT_LENGTH,
  MAX_APPROVAL_REASON_LENGTH,
  type DecideApprovalRequestInput,
} from './approval-types.js';

const VALID_APPROVAL_STATUSES = new Set<string>(Object.values(ApprovalStatus));
const EVENT_REASON_SUMMARY_MAX_LENGTH = 240;

export interface ParsedApprovalDecisionPayload {
  readonly persistenceValue: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput;
  readonly hasDecisionPayload: boolean;
  readonly reasonSummary: string | undefined;
}

/**
 * Strips ASCII control characters (preserving ordinary whitespace and newlines) and redacts
 * embedded credentials, bearer tokens, SQL snippets, and stack traces without corrupting ordinary explanations.
 */
export function sanitizeApprovalText(
  rawValue: unknown,
  fieldName: string,
  maxLength: number,
): string {
  if (typeof rawValue !== 'string') {
    throw new ValidationFailedError(`Invalid ${fieldName}.`, [
      {
        path: [fieldName],
        message: `${fieldName} must be a non-empty string.`,
      },
    ]);
  }

  if (rawValue.length > maxLength) {
    throw new ValidationFailedError(`Invalid ${fieldName}.`, [
      {
        path: [fieldName],
        message: `${fieldName} must not exceed ${maxLength} characters.`,
      },
    ]);
  }

  let normalized = rawValue.replace(/\r\n?/g, '\n');
  normalized = stripDisallowedControlCharacters(normalized);
  normalized = normalized
    .replace(/\n\s*at\s+[^\n]*(?:\n\s*at\s+[^\n]*)*/g, '')
    .replace(
      /(postgresql|postgres|mysql|redis|rediss|amqp|amqps|https?):\/\/[^:@/\s]+:[^@/\s]+@/gi,
      '$1://[REDACTED]@',
    )
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, '$1[REDACTED]')
    .replace(
      /((?:password|passwd|secret|token|api[_-]?key|authorization)\s*[:=]\s*)([^\s,;]+)/gi,
      '$1[REDACTED]',
    )
    .trim();

  if (normalized.length === 0) {
    throw new ValidationFailedError(`Invalid ${fieldName}.`, [
      {
        path: [fieldName],
        message: `${fieldName} must not be empty or whitespace-only.`,
      },
    ]);
  }

  return normalized.length > maxLength ? normalized.slice(0, maxLength).trimEnd() : normalized;
}

export function validateApprovalPrompt(prompt: unknown): string {
  return sanitizeApprovalText(prompt, 'prompt', MAX_APPROVAL_PROMPT_LENGTH);
}

export function derivePublishedApprovalPrompt(title: string, description?: string): string {
  const combined = description !== undefined ? `${title}\n\n${description}` : title;
  return sanitizeApprovalText(combined, 'prompt', MAX_APPROVAL_PROMPT_LENGTH);
}

export function validateApprovalExpiresInMinutes(
  expiresInMinutes: unknown,
  defaultMinutes: number,
): number {
  if (expiresInMinutes === undefined) {
    return defaultMinutes;
  }

  if (
    typeof expiresInMinutes !== 'number' ||
    !Number.isInteger(expiresInMinutes) ||
    expiresInMinutes < APPROVAL_TIMEOUT_MINUTES_MIN ||
    expiresInMinutes > APPROVAL_TIMEOUT_MINUTES_MAX
  ) {
    throw new ValidationFailedError('Invalid expiresInMinutes.', [
      {
        path: ['expiresInMinutes'],
        message: `expiresInMinutes must be an integer between ${APPROVAL_TIMEOUT_MINUTES_MIN} and ${APPROVAL_TIMEOUT_MINUTES_MAX}.`,
      },
    ]);
  }

  return expiresInMinutes;
}

export function validateApprovalStatusFilter(status: unknown): ApprovalStatus {
  if (typeof status === 'string' && VALID_APPROVAL_STATUSES.has(status)) {
    return status as ApprovalStatus;
  }

  throw new ValidationFailedError('Invalid approval status filter.', [
    {
      path: ['status'],
      message: 'status must be a valid ApprovalStatus value.',
    },
  ]);
}

/**
 * Validates optional JSON decision metadata using strict bounds and DbNull/JsonNull distinction.
 */
export function parseAndValidateApprovalMetadata(
  request: Pick<DecideApprovalRequestInput, 'metadata'>,
): ParsedExecutionJsonInput {
  return parseBoundedOptionalJsonValue(
    'metadata' in request && request.metadata !== undefined,
    request.metadata,
    {
      fieldName: 'metadata',
      maxDepth: MAX_APPROVAL_ACTION_METADATA_DEPTH,
      maxBytes: MAX_APPROVAL_ACTION_METADATA_BYTES,
    },
  );
}

/**
 * Validates and packages human decision reason/metadata into safe ApprovalRequest.actionPayload persistence.
 */
export function parseAndValidateApprovalDecisionPayload(
  input: Pick<DecideApprovalRequestInput, 'reason' | 'metadata'>,
): ParsedApprovalDecisionPayload {
  const hasReason = 'reason' in input && input.reason !== undefined;
  const sanitizedReason = hasReason
    ? sanitizeApprovalText(input.reason, 'reason', MAX_APPROVAL_REASON_LENGTH)
    : undefined;

  const parsedMetadata = parseAndValidateApprovalMetadata(input);
  const hasMetadata = parsedMetadata.canonicalDescriptor.present;

  if (sanitizedReason === undefined && !hasMetadata) {
    return {
      persistenceValue: Prisma.DbNull,
      hasDecisionPayload: false,
      reasonSummary: undefined,
    };
  }

  const envelope: Record<string, unknown> = {};
  if (sanitizedReason !== undefined) {
    envelope.reason = sanitizedReason;
  }
  if (hasMetadata) {
    envelope.metadata =
      parsedMetadata.persistenceValue === Prisma.JsonNull ? null : parsedMetadata.persistenceValue;
  }

  return {
    persistenceValue: envelope as Prisma.InputJsonObject,
    hasDecisionPayload: true,
    reasonSummary: sanitizedReason ? summarizeReason(sanitizedReason) : undefined,
  };
}

function stripDisallowedControlCharacters(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const keepWhitespace = code === 9 || code === 10; // \t and \n
    if ((code < 32 && !keepWhitespace) || code === 127) {
      result += ' ';
    } else {
      result += value[index]!;
    }
  }
  return result;
}

function summarizeReason(reason: string): string {
  const singleLine = reason.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= EVENT_REASON_SUMMARY_MAX_LENGTH) {
    return singleLine;
  }
  return `${singleLine.slice(0, EVENT_REASON_SUMMARY_MAX_LENGTH - 3).trimEnd()}...`;
}
