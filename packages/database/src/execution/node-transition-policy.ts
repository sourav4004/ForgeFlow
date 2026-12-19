import { ExecutionStatus, NodeExecutionStatus } from '../client.js';
import { ConflictError } from '../errors/repository-errors.js';
import { type NodeExecutionEventType } from './node-execution-types.js';

export type NodeExecutionConflictReason =
  | 'EXECUTION_NOT_RUNNING'
  | 'LEASE_CONFLICT'
  | 'STALE_ATTEMPT'
  | 'INVALID_ATTEMPT'
  | 'ALREADY_RUNNING'
  | 'ALREADY_COMPLETED'
  | 'ALREADY_STARTED'
  | 'MAX_ATTEMPTS_EXCEEDED'
  | 'DEFERRED_STATE'
  | 'INVALID_TRANSITION';

export interface NodeExecutionConflictDetails {
  readonly executionStatus?: ExecutionStatus;
  readonly nodeStatus?: NodeExecutionStatus | null;
  readonly currentAttempt?: number | null;
  readonly expectedAttempt?: number | null;
}

/**
 * Typed conflict error distinguishing stale attempts, non-running parent executions,
 * terminal nodes, max-attempt exhaustion, and invalid state transitions.
 */
export class NodeExecutionConflictError extends ConflictError {
  public readonly reason: NodeExecutionConflictReason;
  public readonly executionStatus: ExecutionStatus | undefined;
  public readonly nodeStatus: NodeExecutionStatus | null | undefined;
  public readonly currentAttempt: number | null | undefined;
  public readonly expectedAttempt: number | null | undefined;

  constructor(
    reason: NodeExecutionConflictReason,
    message: string,
    details: NodeExecutionConflictDetails = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.reason = reason;
    this.executionStatus = details.executionStatus;
    this.nodeStatus = details.nodeStatus;
    this.currentAttempt = details.currentAttempt;
    this.expectedAttempt = details.expectedAttempt;
  }
}

export const TERMINAL_NODE_EXECUTION_STATUSES: ReadonlySet<NodeExecutionStatus> = new Set([
  NodeExecutionStatus.COMPLETED,
  NodeExecutionStatus.SKIPPED,
  NodeExecutionStatus.CANCELLED,
]);

export const DEFERRED_NODE_EXECUTION_STATUSES: ReadonlySet<NodeExecutionStatus> = new Set([
  NodeExecutionStatus.WAITING_FOR_APPROVAL,
  NodeExecutionStatus.SKIPPED,
  NodeExecutionStatus.CANCELLED,
]);

/**
 * Centralized Phase 2C-C4B NodeExecution transition matrix.
 * Initial checkpoint creation handles missing/PENDING -> RUNNING (attempt 1);
 * explicit retry transition handles FAILED -> RUNNING (attempt + 1).
 */
export const PERMITTED_NODE_EXECUTION_TRANSITIONS: Readonly<
  Record<NodeExecutionStatus, readonly NodeExecutionStatus[]>
> = Object.freeze({
  [NodeExecutionStatus.PENDING]: Object.freeze([NodeExecutionStatus.RUNNING]),
  [NodeExecutionStatus.RUNNING]: Object.freeze([
    NodeExecutionStatus.COMPLETED,
    NodeExecutionStatus.FAILED,
  ]),
  [NodeExecutionStatus.FAILED]: Object.freeze([NodeExecutionStatus.RUNNING]),
  [NodeExecutionStatus.COMPLETED]: Object.freeze([]),
  [NodeExecutionStatus.WAITING_FOR_APPROVAL]: Object.freeze([]),
  [NodeExecutionStatus.SKIPPED]: Object.freeze([]),
  [NodeExecutionStatus.CANCELLED]: Object.freeze([]),
});

export function isTerminalNodeExecutionStatus(status: NodeExecutionStatus): boolean {
  return TERMINAL_NODE_EXECUTION_STATUSES.has(status);
}

export function canTransitionNodeExecutionStatus(
  currentStatus: NodeExecutionStatus | null,
  targetStatus: NodeExecutionStatus,
): boolean {
  if (currentStatus === null) {
    return targetStatus === NodeExecutionStatus.RUNNING;
  }

  const allowed = PERMITTED_NODE_EXECUTION_TRANSITIONS[currentStatus];
  return Array.isArray(allowed) && allowed.includes(targetStatus);
}

export function assertParentExecutionRunning(status: ExecutionStatus): void {
  if (status !== ExecutionStatus.RUNNING) {
    throw new NodeExecutionConflictError(
      'EXECUTION_NOT_RUNNING',
      `Node execution transitions require parent Execution status RUNNING, received ${status}.`,
      { executionStatus: status },
    );
  }
}

export function assertValidNodeAttemptTransition(
  currentStatus: NodeExecutionStatus | null,
  targetStatus: NodeExecutionStatus,
  currentAttempt: number | null,
  expectedAttempt?: number,
): void {
  if (
    expectedAttempt !== undefined &&
    currentAttempt !== null &&
    expectedAttempt !== currentAttempt
  ) {
    if (expectedAttempt < currentAttempt) {
      throw new NodeExecutionConflictError(
        'STALE_ATTEMPT',
        `Stale node attempt ${expectedAttempt}; current attempt is ${currentAttempt}.`,
        { nodeStatus: currentStatus, currentAttempt, expectedAttempt },
      );
    }

    throw new NodeExecutionConflictError(
      'INVALID_ATTEMPT',
      `Expected node attempt ${expectedAttempt} exceeds current attempt ${currentAttempt}.`,
      { nodeStatus: currentStatus, currentAttempt, expectedAttempt },
    );
  }

  if (canTransitionNodeExecutionStatus(currentStatus, targetStatus)) {
    return;
  }

  if (currentStatus === NodeExecutionStatus.COMPLETED) {
    throw new NodeExecutionConflictError(
      'ALREADY_COMPLETED',
      'Node execution is already COMPLETED and cannot transition again.',
      { nodeStatus: currentStatus, currentAttempt, expectedAttempt: expectedAttempt ?? null },
    );
  }

  if (
    currentStatus === NodeExecutionStatus.RUNNING &&
    targetStatus === NodeExecutionStatus.RUNNING
  ) {
    throw new NodeExecutionConflictError(
      'ALREADY_RUNNING',
      'Node execution attempt is already RUNNING.',
      { nodeStatus: currentStatus, currentAttempt, expectedAttempt: expectedAttempt ?? null },
    );
  }

  if (
    (currentStatus !== null && DEFERRED_NODE_EXECUTION_STATUSES.has(currentStatus)) ||
    DEFERRED_NODE_EXECUTION_STATUSES.has(targetStatus)
  ) {
    throw new NodeExecutionConflictError(
      'DEFERRED_STATE',
      `Node transition from ${currentStatus ?? 'NONE'} to ${targetStatus} is deferred and not enabled.`,
      { nodeStatus: currentStatus, currentAttempt, expectedAttempt: expectedAttempt ?? null },
    );
  }

  throw new NodeExecutionConflictError(
    'INVALID_TRANSITION',
    `Node execution cannot transition from ${currentStatus ?? 'NONE'} to ${targetStatus}.`,
    { nodeStatus: currentStatus, currentAttempt, expectedAttempt: expectedAttempt ?? null },
  );
}

export function getNodeExecutionEventType(
  targetStatus: NodeExecutionStatus,
): NodeExecutionEventType {
  if (targetStatus === NodeExecutionStatus.RUNNING) {
    return 'NODE_ATTEMPT_STARTED';
  }
  if (targetStatus === NodeExecutionStatus.COMPLETED) {
    return 'NODE_ATTEMPT_COMPLETED';
  }
  if (targetStatus === NodeExecutionStatus.FAILED) {
    return 'NODE_ATTEMPT_FAILED';
  }

  throw new NodeExecutionConflictError(
    'DEFERRED_STATE',
    `No C4B node lifecycle event type is enabled for status ${targetStatus}.`,
    { nodeStatus: targetStatus },
  );
}
