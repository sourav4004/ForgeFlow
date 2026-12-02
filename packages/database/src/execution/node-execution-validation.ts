import { WorkflowIdentifierSchema } from '@flowforge/contracts';
import { NodeExecutionStatus, type Prisma } from '../client.js';
import { ValidationFailedError } from '../errors/repository-errors.js';
import { parseBoundedOptionalJsonValue } from './execution-validation.js';
import {
  DEFAULT_MAX_NODE_ATTEMPTS,
  MAX_CONFIGURED_NODE_ATTEMPTS,
  MAX_NODE_INPUT_BYTES,
  MAX_NODE_INPUT_DEPTH,
  MAX_NODE_OUTPUT_BYTES,
  MAX_NODE_OUTPUT_DEPTH,
  MIN_MAX_NODE_ATTEMPTS,
  type BeginNextNodeAttemptInput,
  type CompleteNodeAttemptInput,
  type StartNodeAttemptInput,
} from './node-execution-types.js';

const VALID_NODE_EXECUTION_STATUSES = new Set<string>(Object.values(NodeExecutionStatus));

/**
 * Validates a workflow nodeId strictly against @flowforge/contracts WorkflowIdentifierSchema.
 */
export function validatePublishedNodeId(nodeId: unknown): string {
  const parsed = WorkflowIdentifierSchema.safeParse(nodeId);
  if (!parsed.success) {
    throw new ValidationFailedError('Invalid nodeId.', [
      {
        path: ['nodeId'],
        message: parsed.error.issues[0]?.message ?? 'nodeId must be a valid workflow identifier.',
      },
    ]);
  }

  return parsed.data;
}

/**
 * Validates an expected attempt number as a positive integer (>= 1).
 */
export function validateExpectedAttemptNumber(
  attempt: unknown,
  fieldName = 'expectedAttempt',
): number {
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1) {
    throw new ValidationFailedError(`Invalid ${fieldName}.`, [
      {
        path: [fieldName],
        message: `${fieldName} must be a positive integer >= 1.`,
      },
    ]);
  }

  return attempt;
}

/**
 * Validates an optional maximum node attempt bound safely.
 */
export function validateMaxNodeAttempts(maxAttempts: unknown): number {
  if (maxAttempts === undefined) {
    return DEFAULT_MAX_NODE_ATTEMPTS;
  }

  if (
    typeof maxAttempts !== 'number' ||
    !Number.isInteger(maxAttempts) ||
    maxAttempts < MIN_MAX_NODE_ATTEMPTS ||
    maxAttempts > MAX_CONFIGURED_NODE_ATTEMPTS
  ) {
    throw new ValidationFailedError('Invalid maxAttempts.', [
      {
        path: ['maxAttempts'],
        message: `maxAttempts must be an integer between ${MIN_MAX_NODE_ATTEMPTS} and ${MAX_CONFIGURED_NODE_ATTEMPTS}.`,
      },
    ]);
  }

  return maxAttempts;
}

/**
 * Validates an optional NodeExecutionStatus query filter.
 */
export function validateNodeExecutionStatusFilter(status: unknown): NodeExecutionStatus {
  if (typeof status === 'string' && VALID_NODE_EXECUTION_STATUSES.has(status)) {
    return status as NodeExecutionStatus;
  }

  throw new ValidationFailedError('Invalid node execution status filter.', [
    {
      path: ['status'],
      message: 'status must be a valid NodeExecutionStatus value.',
    },
  ]);
}

/**
 * Parses and bounds node input JSON while preserving omitted (DbNull) vs explicit null (JsonNull).
 */
export function parseAndValidateNodeInput(
  request: Pick<StartNodeAttemptInput | BeginNextNodeAttemptInput, 'input'>,
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput {
  return parseBoundedOptionalJsonValue(
    'input' in request && request.input !== undefined,
    request.input,
    {
      fieldName: 'input',
      maxDepth: MAX_NODE_INPUT_DEPTH,
      maxBytes: MAX_NODE_INPUT_BYTES,
    },
  ).persistenceValue;
}

/**
 * Parses and bounds node output JSON while preserving omitted (DbNull) vs explicit null (JsonNull).
 */
export function parseAndValidateNodeOutput(
  request: Pick<CompleteNodeAttemptInput, 'output'>,
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput {
  return parseBoundedOptionalJsonValue(
    'output' in request && request.output !== undefined,
    request.output,
    {
      fieldName: 'output',
      maxDepth: MAX_NODE_OUTPUT_DEPTH,
      maxBytes: MAX_NODE_OUTPUT_BYTES,
    },
  ).persistenceValue;
}
