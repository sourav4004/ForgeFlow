import { createHash } from 'node:crypto';
import { ExecutionStatus, Prisma } from '../client.js';
import { ValidationFailedError } from '../errors/repository-errors.js';
import { serializeCanonicalJson } from '../publishing/workflow-snapshot.js';
import {
  SUPPORTED_EXECUTION_TRIGGER_TYPES,
  type CreateExecutionRequestInput,
  type SupportedExecutionTriggerType,
} from './execution-types.js';

export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const MAX_EXECUTION_INPUT_DEPTH = 32;
export const MAX_EXECUTION_INPUT_BYTES = 262_144;

const VALID_EXECUTION_STATUSES = new Set<string>(Object.values(ExecutionStatus));

export type ExecutionInputCanonicalDescriptor =
  { readonly present: false } | { readonly present: true; readonly canonicalJson: string };

export interface ParsedExecutionJsonInput {
  readonly persistenceValue: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput;
  readonly canonicalDescriptor: ExecutionInputCanonicalDescriptor;
}

export interface ExecutionRequestFingerprintInput {
  readonly actorUserId: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly triggerType: SupportedExecutionTriggerType;
  readonly inputDescriptor: ExecutionInputCanonicalDescriptor;
}

/**
 * Validates that the trigger type uses an active Phase 2C-C3A execution trigger.
 * Webhook, cron, and schedule triggers remain explicitly unsupported until later milestones.
 */
export function validateExecutionTriggerType(triggerType: unknown): SupportedExecutionTriggerType {
  if (triggerType === undefined) {
    return 'MANUAL';
  }

  if (
    typeof triggerType === 'string' &&
    SUPPORTED_EXECUTION_TRIGGER_TYPES.includes(triggerType as SupportedExecutionTriggerType)
  ) {
    return triggerType as SupportedExecutionTriggerType;
  }

  throw new ValidationFailedError('Unsupported execution triggerType.', [
    {
      path: ['triggerType'],
      message: `triggerType must be one of: ${SUPPORTED_EXECUTION_TRIGGER_TYPES.join(', ')}.`,
    },
  ]);
}

/**
 * Validates a required caller-supplied idempotency key for bounded length and safe characters.
 */
export function validateIdempotencyKey(idempotencyKey: unknown): string {
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    throw new ValidationFailedError('Invalid idempotencyKey.', [
      {
        path: ['idempotencyKey'],
        message: `idempotencyKey is required and must be 1..${MAX_IDEMPOTENCY_KEY_LENGTH} characters matching [A-Za-z0-9._:-].`,
      },
    ]);
  }

  return idempotencyKey;
}

/**
 * Derives a fixed-length, tenant-namespaced global OutboxEvent.idempotencyKey
 * so two workspaces using the same client idempotency key remain completely isolated.
 */
export function deriveNamespacedOutboxIdempotencyKey(
  workspaceId: string,
  idempotencyKey: string,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(['execution:start:v1', workspaceId, idempotencyKey]), 'utf8')
    .digest('hex');
  return `exec_req_v1:${digest}`;
}

/**
 * Validates an optional ExecutionStatus query filter.
 */
export function validateExecutionStatusFilter(status: unknown): ExecutionStatus {
  if (typeof status === 'string' && VALID_EXECUTION_STATUSES.has(status)) {
    return status as ExecutionStatus;
  }

  throw new ValidationFailedError('Invalid execution status filter.', [
    {
      path: ['status'],
      message: 'status must be a valid ExecutionStatus value.',
    },
  ]);
}

export interface BoundedJsonValidationOptions {
  readonly fieldName: string;
  readonly maxDepth: number;
  readonly maxBytes: number;
}

/**
 * Parses and bounds an optional JSON payload while preserving omitted (DbNull) vs explicit null (JsonNull).
 */
export function parseBoundedOptionalJsonValue(
  hasProperty: boolean,
  rawValue: unknown,
  options: BoundedJsonValidationOptions,
): ParsedExecutionJsonInput {
  if (!hasProperty || rawValue === undefined) {
    return {
      persistenceValue: Prisma.DbNull,
      canonicalDescriptor: { present: false },
    };
  }

  if (rawValue === null) {
    return {
      persistenceValue: Prisma.JsonNull,
      canonicalDescriptor: { present: true, canonicalJson: 'null' },
    };
  }

  const seen = new Set<object>();
  const cloned = validateAndCloneStrictJson(rawValue, 0, seen, [options.fieldName], options);
  const canonicalJson = serializeCanonicalJson(cloned);
  const byteLength = Buffer.byteLength(canonicalJson, 'utf8');

  if (byteLength > options.maxBytes) {
    throw new ValidationFailedError(
      `Execution ${options.fieldName} exceeds maximum serialized byte size.`,
      [
        {
          path: [options.fieldName],
          message: `Execution ${options.fieldName} serialized UTF-8 payload must not exceed ${options.maxBytes} bytes.`,
        },
      ],
    );
  }

  return {
    persistenceValue: cloned as Prisma.InputJsonValue,
    canonicalDescriptor: { present: true, canonicalJson },
  };
}

/**
 * Parses and bounds execution input JSON while preserving omitted (DbNull) vs explicit null (JsonNull).
 */
export function parseAndValidateExecutionJsonInput(
  request: Pick<CreateExecutionRequestInput, 'input'>,
): ParsedExecutionJsonInput {
  return parseBoundedOptionalJsonValue(
    'input' in request && request.input !== undefined,
    request.input,
    {
      fieldName: 'input',
      maxDepth: MAX_EXECUTION_INPUT_DEPTH,
      maxBytes: MAX_EXECUTION_INPUT_BYTES,
    },
  );
}

/**
 * Computes a deterministic SHA-256 fingerprint covering actor, tenant hierarchy, triggerType, and input.
 */
export function computeExecutionRequestFingerprint(
  params: ExecutionRequestFingerprintInput,
): string {
  const canonical = serializeCanonicalJson({
    actorUserId: params.actorUserId,
    workspaceId: params.workspaceId,
    workflowId: params.workflowId,
    workflowVersionId: params.workflowVersionId,
    triggerType: params.triggerType,
    inputDescriptor: params.inputDescriptor,
  });

  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function validateAndCloneStrictJson(
  value: unknown,
  depth: number,
  seen: Set<object>,
  path: readonly (string | number)[],
  options: BoundedJsonValidationOptions,
): Prisma.InputJsonValue | null {
  if (depth > options.maxDepth) {
    throw new ValidationFailedError(
      `Execution ${options.fieldName} exceeds maximum nesting depth.`,
      [
        {
          path,
          message: `Execution ${options.fieldName} nesting depth must not exceed ${options.maxDepth}.`,
        },
      ],
    );
  }

  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ValidationFailedError(
        `Execution ${options.fieldName} contains a non-finite number.`,
        [
          {
            path,
            message: `Execution ${options.fieldName} numbers must be finite JSON numbers.`,
          },
        ],
      );
    }
    return Object.is(value, -0) ? 0 : value;
  }

  if (typeof value !== 'object') {
    throw new ValidationFailedError(`Execution ${options.fieldName} contains non-JSON data.`, [
      {
        path,
        message: `Unsupported value of type "${typeof value}" in JSON execution ${options.fieldName}.`,
      },
    ]);
  }

  if (seen.has(value)) {
    throw new ValidationFailedError(
      `Execution ${options.fieldName} contains a circular reference.`,
      [
        {
          path,
          message: `Execution ${options.fieldName} must not contain circular object references.`,
        },
      ],
    );
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const result: (Prisma.InputJsonValue | null)[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value) || value[index] === undefined) {
          throw new ValidationFailedError(
            `Execution ${options.fieldName} array contains undefined or sparse holes.`,
            [
              {
                path: [...path, index],
                message: `Execution ${options.fieldName} arrays must contain valid JSON values at every index.`,
              },
            ],
          );
        }
        result.push(
          validateAndCloneStrictJson(value[index], depth + 1, seen, [...path, index], options),
        );
      }
      return result as Prisma.InputJsonArray;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new ValidationFailedError(
        `Execution ${options.fieldName} contains an unsupported object instance.`,
        [
          {
            path,
            message: `Execution ${options.fieldName} objects must be plain JSON objects.`,
          },
        ],
      );
    }

    const cloned: Record<string, Prisma.InputJsonValue | null> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (entryValue === undefined) {
        throw new ValidationFailedError(
          `Execution ${options.fieldName} contains an undefined property value.`,
          [
            {
              path: [...path, key],
              message: `Execution ${options.fieldName} object properties must not be undefined.`,
            },
          ],
        );
      }

      const validatedEntry = validateAndCloneStrictJson(
        entryValue,
        depth + 1,
        seen,
        [...path, key],
        options,
      );
      Object.defineProperty(cloned, key, {
        value: validatedEntry,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    return cloned as Prisma.InputJsonObject;
  } finally {
    seen.delete(value);
  }
}
