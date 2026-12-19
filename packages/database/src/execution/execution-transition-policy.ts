import { ExecutionStatus } from '../client.js';
import { ConflictError } from '../errors/repository-errors.js';
import { type ExecutionLifecycleEventType } from './execution-lifecycle-types.js';

export type ExecutionTransitionConflictReason =
  | 'ALREADY_RUNNING'
  | 'ALREADY_TERMINAL'
  | 'DEFERRED_STATE'
  | 'INVALID_TRANSITION'
  | 'LEASE_CONFLICT';

/**
 * Typed conflict error raised when an execution transition violates the lifecycle state machine
 * (invalid transition, duplicate start, or concurrent/terminal overwrite).
 */
export class ExecutionTransitionConflictError extends ConflictError {
  public readonly reason: ExecutionTransitionConflictReason;
  public readonly currentStatus: ExecutionStatus;
  public readonly targetStatus: ExecutionStatus;

  constructor(
    reason: ExecutionTransitionConflictReason,
    currentStatus: ExecutionStatus,
    targetStatus: ExecutionStatus,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.reason = reason;
    this.currentStatus = currentStatus;
    this.targetStatus = targetStatus;
  }
}

export const TERMINAL_EXECUTION_STATUSES: ReadonlySet<ExecutionStatus> = new Set([
  ExecutionStatus.COMPLETED,
  ExecutionStatus.FAILED,
  ExecutionStatus.CANCELLED,
]);

export const DEFERRED_EXECUTION_STATUSES: ReadonlySet<ExecutionStatus> = new Set([
  ExecutionStatus.PAUSED,
  ExecutionStatus.WAITING_FOR_APPROVAL,
  ExecutionStatus.CANCELLED,
]);

/**
 * Centralized Phase 2C-C4A execution lifecycle transition policy.
 * `PAUSED`, `WAITING_FOR_APPROVAL`, and `CANCELLED` remain deferred until later milestones.
 */
export const PERMITTED_EXECUTION_TRANSITIONS: Readonly<
  Record<ExecutionStatus, readonly ExecutionStatus[]>
> = Object.freeze({
  [ExecutionStatus.PENDING]: Object.freeze([ExecutionStatus.RUNNING]),
  [ExecutionStatus.RUNNING]: Object.freeze([ExecutionStatus.COMPLETED, ExecutionStatus.FAILED]),
  [ExecutionStatus.PAUSED]: Object.freeze([]),
  [ExecutionStatus.WAITING_FOR_APPROVAL]: Object.freeze([]),
  [ExecutionStatus.COMPLETED]: Object.freeze([]),
  [ExecutionStatus.FAILED]: Object.freeze([]),
  [ExecutionStatus.CANCELLED]: Object.freeze([]),
});

export function isTerminalExecutionStatus(status: ExecutionStatus): boolean {
  return TERMINAL_EXECUTION_STATUSES.has(status);
}

export function canTransitionExecutionStatus(
  currentStatus: ExecutionStatus,
  targetStatus: ExecutionStatus,
): boolean {
  const allowedTargets = PERMITTED_EXECUTION_TRANSITIONS[currentStatus];
  return Array.isArray(allowedTargets) && allowedTargets.includes(targetStatus);
}

export function assertValidExecutionTransition(
  currentStatus: ExecutionStatus,
  targetStatus: ExecutionStatus,
): void {
  if (canTransitionExecutionStatus(currentStatus, targetStatus)) {
    return;
  }

  if (isTerminalExecutionStatus(currentStatus)) {
    throw new ExecutionTransitionConflictError(
      'ALREADY_TERMINAL',
      currentStatus,
      targetStatus,
      `Execution is already in terminal status ${currentStatus} and cannot transition to ${targetStatus}.`,
    );
  }

  if (currentStatus === ExecutionStatus.RUNNING && targetStatus === ExecutionStatus.RUNNING) {
    throw new ExecutionTransitionConflictError(
      'ALREADY_RUNNING',
      currentStatus,
      targetStatus,
      'Execution is already RUNNING and cannot be started again.',
    );
  }

  if (
    DEFERRED_EXECUTION_STATUSES.has(currentStatus) ||
    DEFERRED_EXECUTION_STATUSES.has(targetStatus)
  ) {
    throw new ExecutionTransitionConflictError(
      'DEFERRED_STATE',
      currentStatus,
      targetStatus,
      `Execution transition from ${currentStatus} to ${targetStatus} is deferred and not enabled.`,
    );
  }

  throw new ExecutionTransitionConflictError(
    'INVALID_TRANSITION',
    currentStatus,
    targetStatus,
    `Execution cannot transition directly from ${currentStatus} to ${targetStatus}.`,
  );
}

export function getExecutionLifecycleEventType(
  targetStatus: ExecutionStatus,
): ExecutionLifecycleEventType {
  if (targetStatus === ExecutionStatus.RUNNING) {
    return 'EXECUTION_STARTED';
  }
  if (targetStatus === ExecutionStatus.COMPLETED) {
    return 'EXECUTION_COMPLETED';
  }
  if (targetStatus === ExecutionStatus.FAILED) {
    return 'EXECUTION_FAILED';
  }

  throw new ExecutionTransitionConflictError(
    'DEFERRED_STATE',
    targetStatus,
    targetStatus,
    `No C4A lifecycle event type is enabled for target status ${targetStatus}.`,
  );
}
