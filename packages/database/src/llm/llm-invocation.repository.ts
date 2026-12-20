import { ExecutionStatus, LlmInvocationStatus, Prisma, type PrismaClient } from '../client.js';
import {
  assertValidResourceId,
  type PrismaClientOrTransaction,
} from '../access/workspace-access.js';
import {
  mapPrismaRepositoryError,
  ResourceNotFoundError,
  ValidationFailedError,
} from '../errors/repository-errors.js';
import {
  appendExecutionEventTx,
  buildLlmInvocationEventPayload,
  type LlmInvocationEventType,
} from '../execution/execution-events.js';
import {
  parseAndSanitizeExecutionError,
  validateExecutionRuntimeContext,
  validateExpectedExecutionLeaseToken,
  type TrustedExecutionRuntimeContext,
} from '../execution/execution-lifecycle-types.js';
import {
  parseAndValidateNodeOutput,
  validateExpectedAttemptNumber,
  validatePublishedNodeId,
} from '../execution/node-execution-validation.js';
import {
  LlmInvocationConflictError,
  MAX_LLM_MODEL_LENGTH,
  MAX_LLM_PROVIDER_LENGTH,
  MAX_LLM_PROVIDER_RESPONSE_ID_LENGTH,
  SHA256_HEX_PATTERN,
  type BeginLlmInvocationInput,
  type CompleteLlmInvocationInput,
  type LlmInvocationRecord,
  type LlmInvocationTransitionResult,
  type MarkLlmInvocationOutcomeInput,
  type RecordLlmInvocationResponseInput,
} from './llm-invocation-types.js';

const LLM_INVOCATION_SELECT = {
  id: true,
  executionId: true,
  nodeExecutionId: true,
  nodeId: true,
  nodeAttempt: true,
  provider: true,
  model: true,
  requestFingerprint: true,
  status: true,
  providerResponseId: true,
  response: true,
  error: true,
  startedAt: true,
  responseStoredAt: true,
  completedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

interface LockedExecutionLeaseRow {
  readonly id: string;
  readonly status: ExecutionStatus;
  readonly leaseOwner: string | null;
  readonly leaseToken: string | null;
  readonly isLeaseActive: boolean;
  readonly dbNow: Date | string;
}

interface LockedLlmInvocationRow {
  readonly id: string;
  readonly status: LlmInvocationStatus;
  readonly nodeExecutionId: string;
  readonly nodeId: string;
  readonly nodeAttempt: number;
  readonly provider: string;
  readonly model: string;
  readonly requestFingerprint: string;
}

/**
 * Durable execution-lease-fenced invocation ledger for external LLM requests.
 *
 * COST-SAFETY & CONCURRENCY CONTRACT:
 * - Uniqueness `@@unique([executionId, nodeId])` guarantees at most one automatic
 *   invocation record per execution/node.
 * - Lock order across all mutations is strictly:
 *   `Execution (FOR UPDATE) -> LlmInvocation (FOR UPDATE) -> ExecutionEvent`.
 * - Every mutation verifies `Execution.status === RUNNING`, `leaseOwner === workerId`,
 *   `leaseToken === expectedExecutionLeaseToken`, and PostgreSQL `leaseExpiresAt > NOW()`.
 * - Stores SHA-256 `requestFingerprint` rather than duplicating full raw prompt contents
 *   and never stores API keys or model thought traces.
 */
export class LlmInvocationRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Reads the persisted invocation record for `(executionId, nodeId)`, if any.
   */
  public async getInvocationForNode(
    executionId: string,
    nodeId: string,
  ): Promise<LlmInvocationRecord | null> {
    const validExecutionId = assertValidResourceId(executionId, 'executionId');
    const validNodeId = validatePublishedNodeId(nodeId);

    try {
      return await this.prisma.llmInvocation.findUnique({
        where: {
          executionId_nodeId: {
            executionId: validExecutionId,
            nodeId: validNodeId,
          },
        },
        select: LLM_INVOCATION_SELECT,
      });
    } catch (error) {
      throw mapPrismaRepositoryError(error);
    }
  }

  /**
   * Atomically creates a `REQUEST_STARTED` ledger entry BEFORE calling the external LLM provider.
   * Rejects duplicate invocations on `(executionId, nodeId)` with `LlmInvocationConflictError('ALREADY_EXISTS')`.
   */
  public async beginInvocation(
    runtime: TrustedExecutionRuntimeContext,
    input: BeginLlmInvocationInput,
  ): Promise<LlmInvocationTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const expectedLeaseToken = validateExpectedExecutionLeaseToken(
      input.expectedExecutionLeaseToken,
    );
    const nodeExecutionId = assertValidResourceId(input.nodeExecutionId, 'nodeExecutionId');
    const nodeId = validatePublishedNodeId(input.nodeId);
    const nodeAttempt = validateExpectedAttemptNumber(input.nodeAttempt, 'nodeAttempt');
    const provider = validateBoundedText(input.provider, 'provider', MAX_LLM_PROVIDER_LENGTH);
    const model = validateBoundedText(input.model, 'model', MAX_LLM_MODEL_LENGTH);
    const requestFingerprint = validateRequestFingerprint(input.requestFingerprint);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const exec = await lockAndVerifyExecutionLease(
          tx,
          executionId,
          validRuntime.workerId,
          expectedLeaseToken,
        );

        const nodeRow = await tx.nodeExecution.findFirst({
          where: {
            id: nodeExecutionId,
            executionId: exec.id,
            nodeId,
          },
          select: { id: true },
        });
        if (!nodeRow) {
          throw new ResourceNotFoundError('NodeExecution checkpoint was not found for invocation.');
        }

        const existing = await lockInvocationRow(tx, exec.id, nodeId);
        if (existing !== null) {
          throw new LlmInvocationConflictError(
            'ALREADY_EXISTS',
            `LLM invocation already exists for node '${nodeId}' in execution '${exec.id}' (status: ${existing.status}).`,
            { currentStatus: existing.status },
          );
        }

        const created = await tx.llmInvocation.create({
          data: {
            executionId: exec.id,
            nodeExecutionId,
            nodeId,
            nodeAttempt,
            provider,
            model,
            requestFingerprint,
            status: LlmInvocationStatus.REQUEST_STARTED,
            providerResponseId: null,
            response: Prisma.DbNull,
            error: Prisma.DbNull,
            startedAt: exec.dbNow,
            responseStoredAt: null,
            completedAt: null,
          },
          select: LLM_INVOCATION_SELECT,
        });

        const event = await appendLlmEvent(
          tx,
          validRuntime.workerId,
          created,
          'LLM_INVOCATION_STARTED',
          {
            hasResponse: false,
          },
        );

        return { invocation: created, event };
      });
    } catch (error) {
      if (isUniqueConstraintViolation(error)) {
        throw new LlmInvocationConflictError(
          'ALREADY_EXISTS',
          `LLM invocation already exists for node '${nodeId}' in execution '${executionId}'.`,
          { cause: error },
        );
      }
      if (error instanceof LlmInvocationConflictError) {
        throw error;
      }
      throw mapPrismaRepositoryError(error);
    }
  }

  /**
   * Durably persists the normalized provider response (`REQUEST_STARTED -> RESPONSE_STORED`)
   * strictly under the active execution lease before completing `NodeExecution`.
   */
  public async recordInvocationResponse(
    runtime: TrustedExecutionRuntimeContext,
    input: RecordLlmInvocationResponseInput,
  ): Promise<LlmInvocationTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const expectedLeaseToken = validateExpectedExecutionLeaseToken(
      input.expectedExecutionLeaseToken,
    );
    const nodeId = validatePublishedNodeId(input.nodeId);
    const providerResponseId =
      input.providerResponseId !== undefined && input.providerResponseId !== null
        ? validateBoundedText(
            input.providerResponseId,
            'providerResponseId',
            MAX_LLM_PROVIDER_RESPONSE_ID_LENGTH,
          )
        : null;
    const responsePayload = parseAndValidateNodeOutput({ output: input.response });

    try {
      return await this.prisma.$transaction(async (tx) => {
        const exec = await lockAndVerifyExecutionLease(
          tx,
          executionId,
          validRuntime.workerId,
          expectedLeaseToken,
        );

        const existing = await lockInvocationRow(tx, exec.id, nodeId);
        if (!existing) {
          throw new ResourceNotFoundError('LLM invocation record was not found.');
        }

        if (existing.status !== LlmInvocationStatus.REQUEST_STARTED) {
          throw new LlmInvocationConflictError(
            'INVALID_TRANSITION',
            `Cannot record LLM response from status '${existing.status}'. Expected 'REQUEST_STARTED'.`,
            { currentStatus: existing.status },
          );
        }

        const updated = await tx.llmInvocation.update({
          where: { id: existing.id },
          data: {
            status: LlmInvocationStatus.RESPONSE_STORED,
            providerResponseId,
            response: responsePayload,
            responseStoredAt: exec.dbNow,
          },
          select: LLM_INVOCATION_SELECT,
        });

        const event = await appendLlmEvent(
          tx,
          validRuntime.workerId,
          updated,
          'LLM_INVOCATION_RESPONSE_STORED',
          { hasResponse: true },
        );

        return { invocation: updated, event };
      });
    } catch (error) {
      if (error instanceof LlmInvocationConflictError) {
        throw error;
      }
      throw mapPrismaRepositoryError(error);
    }
  }

  /**
   * Transitions a durably received invocation (`RESPONSE_STORED -> COMPLETED`) under active lease fencing.
   */
  public async completeInvocation(
    runtime: TrustedExecutionRuntimeContext,
    input: CompleteLlmInvocationInput,
  ): Promise<LlmInvocationTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const expectedLeaseToken = validateExpectedExecutionLeaseToken(
      input.expectedExecutionLeaseToken,
    );
    const nodeId = validatePublishedNodeId(input.nodeId);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const exec = await lockAndVerifyExecutionLease(
          tx,
          executionId,
          validRuntime.workerId,
          expectedLeaseToken,
        );

        const existing = await lockInvocationRow(tx, exec.id, nodeId);
        if (!existing) {
          throw new ResourceNotFoundError('LLM invocation record was not found.');
        }

        if (existing.status !== LlmInvocationStatus.RESPONSE_STORED) {
          throw new LlmInvocationConflictError(
            'INVALID_TRANSITION',
            `Cannot complete LLM invocation from status '${existing.status}'. Expected 'RESPONSE_STORED'.`,
            { currentStatus: existing.status },
          );
        }

        const updated = await tx.llmInvocation.update({
          where: { id: existing.id },
          data: {
            status: LlmInvocationStatus.COMPLETED,
            completedAt: exec.dbNow,
          },
          select: LLM_INVOCATION_SELECT,
        });

        const event = await appendLlmEvent(
          tx,
          validRuntime.workerId,
          updated,
          'LLM_INVOCATION_COMPLETED',
          { hasResponse: true },
        );

        return { invocation: updated, event };
      });
    } catch (error) {
      if (error instanceof LlmInvocationConflictError) {
        throw error;
      }
      throw mapPrismaRepositoryError(error);
    }
  }

  /**
   * Marks an in-flight invocation (`REQUEST_STARTED -> OUTCOME_UNKNOWN`) when a worker crash,
   * timeout, or network interruption prevents confirming whether the provider processed the request.
   */
  public async markInvocationOutcomeUnknown(
    runtime: TrustedExecutionRuntimeContext,
    input: MarkLlmInvocationOutcomeInput,
  ): Promise<LlmInvocationTransitionResult> {
    return this.transitionInFlightFailure(
      runtime,
      input,
      LlmInvocationStatus.OUTCOME_UNKNOWN,
      'LLM_INVOCATION_OUTCOME_UNKNOWN',
    );
  }

  /**
   * Marks an in-flight invocation (`REQUEST_STARTED -> FAILED`) strictly for confirmed provider rejections.
   */
  public async markInvocationFailed(
    runtime: TrustedExecutionRuntimeContext,
    input: MarkLlmInvocationOutcomeInput,
  ): Promise<LlmInvocationTransitionResult> {
    return this.transitionInFlightFailure(
      runtime,
      input,
      LlmInvocationStatus.FAILED,
      'LLM_INVOCATION_FAILED',
    );
  }

  private async transitionInFlightFailure(
    runtime: TrustedExecutionRuntimeContext,
    input: MarkLlmInvocationOutcomeInput,
    targetStatus: 'OUTCOME_UNKNOWN' | 'FAILED',
    eventType: 'LLM_INVOCATION_OUTCOME_UNKNOWN' | 'LLM_INVOCATION_FAILED',
  ): Promise<LlmInvocationTransitionResult> {
    const validRuntime = validateExecutionRuntimeContext(runtime);
    const executionId = assertValidResourceId(input.executionId, 'executionId');
    const expectedLeaseToken = validateExpectedExecutionLeaseToken(
      input.expectedExecutionLeaseToken,
    );
    const nodeId = validatePublishedNodeId(input.nodeId);
    const parsedError = parseAndSanitizeExecutionError(input.error);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const exec = await lockAndVerifyExecutionLease(
          tx,
          executionId,
          validRuntime.workerId,
          expectedLeaseToken,
        );

        const existing = await lockInvocationRow(tx, exec.id, nodeId);
        if (!existing) {
          throw new ResourceNotFoundError('LLM invocation record was not found.');
        }

        if (existing.status !== LlmInvocationStatus.REQUEST_STARTED) {
          throw new LlmInvocationConflictError(
            'INVALID_TRANSITION',
            `Cannot transition LLM invocation from '${existing.status}' to '${targetStatus}'. Expected 'REQUEST_STARTED'.`,
            { currentStatus: existing.status },
          );
        }

        const updated = await tx.llmInvocation.update({
          where: { id: existing.id },
          data: {
            status: targetStatus,
            error: parsedError.persistenceValue,
            completedAt: exec.dbNow,
          },
          select: LLM_INVOCATION_SELECT,
        });

        const event = await appendLlmEvent(tx, validRuntime.workerId, updated, eventType, {
          hasResponse: false,
          error: parsedError.summary,
        });

        return { invocation: updated, event };
      });
    } catch (error) {
      if (error instanceof LlmInvocationConflictError) {
        throw error;
      }
      throw mapPrismaRepositoryError(error);
    }
  }
}

async function lockAndVerifyExecutionLease(
  tx: PrismaClientOrTransaction,
  executionId: string,
  workerId: string,
  expectedLeaseToken: string,
): Promise<{ readonly id: string; readonly dbNow: Date }> {
  const rows = await tx.$queryRaw<LockedExecutionLeaseRow[]>(
    Prisma.sql`
      SELECT
        "id",
        "status",
        "leaseOwner",
        "leaseToken",
        ("leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" > NOW()) AS "isLeaseActive",
        NOW() AS "dbNow"
      FROM "Execution"
      WHERE "id" = ${executionId}
      FOR UPDATE
    `,
  );

  const row = rows[0];
  if (!row) {
    throw new ResourceNotFoundError('Execution was not found.');
  }

  if (row.status !== ExecutionStatus.RUNNING) {
    throw new LlmInvocationConflictError(
      'EXECUTION_NOT_RUNNING',
      `Execution must be RUNNING to mutate LLM invocation state (current status: ${row.status}).`,
    );
  }

  if (
    row.leaseOwner !== workerId ||
    row.leaseToken === null ||
    row.leaseToken !== expectedLeaseToken ||
    row.isLeaseActive !== true
  ) {
    throw new LlmInvocationConflictError(
      'LEASE_CONFLICT',
      'Worker does not hold an active unexpired execution lease for this LLM invocation mutation.',
    );
  }

  const dbNow = row.dbNow instanceof Date ? row.dbNow : new Date(row.dbNow);
  return { id: row.id, dbNow };
}

async function lockInvocationRow(
  tx: PrismaClientOrTransaction,
  executionId: string,
  nodeId: string,
): Promise<LockedLlmInvocationRow | null> {
  const rows = await tx.$queryRaw<LockedLlmInvocationRow[]>(
    Prisma.sql`
      SELECT
        "id",
        "status",
        "nodeExecutionId",
        "nodeId",
        "nodeAttempt",
        "provider",
        "model",
        "requestFingerprint"
      FROM "LlmInvocation"
      WHERE "executionId" = ${executionId}
        AND "nodeId" = ${nodeId}
      FOR UPDATE
    `,
  );
  return rows[0] ?? null;
}

async function appendLlmEvent(
  tx: PrismaClientOrTransaction,
  workerId: string,
  invocation: LlmInvocationRecord,
  eventType: LlmInvocationEventType,
  extra: {
    readonly hasResponse: boolean;
    readonly error?: ReturnType<typeof parseAndSanitizeExecutionError>['summary'];
  },
) {
  return appendExecutionEventTx(tx, {
    executionId: invocation.executionId,
    type: eventType,
    payload: buildLlmInvocationEventPayload({
      invocationId: invocation.id,
      workerId,
      nodeId: invocation.nodeId,
      nodeExecutionId: invocation.nodeExecutionId,
      nodeAttempt: invocation.nodeAttempt,
      provider: invocation.provider,
      model: invocation.model,
      requestFingerprint: invocation.requestFingerprint,
      status: invocation.status,
      providerResponseId: invocation.providerResponseId,
      hasResponse: extra.hasResponse,
      ...(extra.error !== undefined ? { error: extra.error } : {}),
    }),
  });
}

function validateBoundedText(value: unknown, fieldName: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new ValidationFailedError(`Invalid ${fieldName}.`, [
      { path: [fieldName], message: `${fieldName} must be a non-empty string.` },
    ]);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new ValidationFailedError(`Invalid ${fieldName}.`, [
      {
        path: [fieldName],
        message: `${fieldName} must be 1..${maxLength} non-whitespace characters.`,
      },
    ]);
  }
  return trimmed;
}

function validateRequestFingerprint(value: unknown): string {
  if (typeof value !== 'string' || !SHA256_HEX_PATTERN.test(value)) {
    throw new ValidationFailedError('Invalid requestFingerprint.', [
      {
        path: ['requestFingerprint'],
        message: 'requestFingerprint must be a lowercase 64-character SHA-256 hex string.',
      },
    ]);
  }
  return value;
}

function isUniqueConstraintViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const record = error as { code?: unknown };
  return record.code === 'P2002';
}
