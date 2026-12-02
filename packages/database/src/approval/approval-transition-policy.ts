import { ApprovalStatus, type ExecutionStatus, type NodeExecutionStatus } from '../client.js';
import { ConflictError } from '../errors/repository-errors.js';
import { type ApprovalEventType } from './approval-types.js';

export type ApprovalConflictReason =
  | 'EXECUTION_NOT_RUNNING'
  | 'NODE_NOT_RUNNING'
  | 'UNSUPPORTED_APPROVAL_GATE'
  | 'OBSOLETE_ATTEMPT'
  | 'DUPLICATE_PENDING_REQUEST'
  | 'DUPLICATE_REQUEST_CONFLICT'
  | 'ALREADY_APPROVED'
  | 'ALREADY_REJECTED'
  | 'APPROVAL_EXPIRED'
  | 'DEFERRED_STATE'
  | 'INVALID_TRANSITION';

export interface ApprovalConflictDetails {
  readonly approvalStatus?: ApprovalStatus;
  readonly executionStatus?: ExecutionStatus;
  readonly nodeStatus?: NodeExecutionStatus;
  readonly expectedAttempt?: number;
  readonly actualAttempt?: number;
  readonly expiresAt?: Date | null;
}

/**
 * Typed domain conflict error raised for invalid approval state transitions,
 * duplicate/conflicting requests, expired deadlines, obsolete node attempts,
 * unsupported gate types, or incompatible parent execution/node states.
 */
export class ApprovalConflictError extends ConflictError {
  public readonly reason: ApprovalConflictReason;
  public readonly approvalStatus: ApprovalStatus | undefined;
  public readonly executionStatus: ExecutionStatus | undefined;
  public readonly nodeStatus: NodeExecutionStatus | undefined;
  public readonly expectedAttempt: number | undefined;
  public readonly actualAttempt: number | undefined;
  public readonly expiresAt: Date | null | undefined;

  constructor(
    reason: ApprovalConflictReason,
    message: string,
    details: ApprovalConflictDetails = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.reason = reason;
    this.approvalStatus = details.approvalStatus;
    this.executionStatus = details.executionStatus;
    this.nodeStatus = details.nodeStatus;
    this.expectedAttempt = details.expectedAttempt;
    this.actualAttempt = details.actualAttempt;
    this.expiresAt = details.expiresAt;
  }
}

export const TERMINAL_APPROVAL_STATUSES: ReadonlySet<ApprovalStatus> = new Set([
  ApprovalStatus.APPROVED,
  ApprovalStatus.REJECTED,
  ApprovalStatus.EXPIRED,
  ApprovalStatus.CANCELLED,
]);

export const DEFERRED_APPROVAL_STATUSES: ReadonlySet<ApprovalStatus> = new Set([
  ApprovalStatus.EXPIRED,
  ApprovalStatus.CANCELLED,
]);

/**
 * Centralized Phase 2C-C4C ApprovalRequest state machine.
 * Only `PENDING -> APPROVED | REJECTED` transitions are active.
 * Materializing `EXPIRED` and `CANCELLED` rows remains deferred until Phase 3 scheduler/cancellation work.
 */
export const PERMITTED_APPROVAL_TRANSITIONS: Readonly<
  Record<ApprovalStatus, readonly ApprovalStatus[]>
> = Object.freeze({
  [ApprovalStatus.PENDING]: Object.freeze([ApprovalStatus.APPROVED, ApprovalStatus.REJECTED]),
  [ApprovalStatus.APPROVED]: Object.freeze([]),
  [ApprovalStatus.REJECTED]: Object.freeze([]),
  [ApprovalStatus.EXPIRED]: Object.freeze([]),
  [ApprovalStatus.CANCELLED]: Object.freeze([]),
});

export function isTerminalApprovalStatus(status: ApprovalStatus): boolean {
  return TERMINAL_APPROVAL_STATUSES.has(status);
}

export function canTransitionApprovalStatus(
  currentStatus: ApprovalStatus,
  targetStatus: ApprovalStatus,
): boolean {
  const allowed = PERMITTED_APPROVAL_TRANSITIONS[currentStatus];
  return Array.isArray(allowed) && allowed.includes(targetStatus);
}

export function assertValidApprovalTransition(
  currentStatus: ApprovalStatus,
  targetStatus: ApprovalStatus,
): void {
  if (canTransitionApprovalStatus(currentStatus, targetStatus)) {
    return;
  }

  if (currentStatus === ApprovalStatus.APPROVED) {
    throw new ApprovalConflictError(
      'ALREADY_APPROVED',
      'Approval request has already been APPROVED and cannot be resolved again.',
      { approvalStatus: currentStatus },
    );
  }

  if (currentStatus === ApprovalStatus.REJECTED) {
    throw new ApprovalConflictError(
      'ALREADY_REJECTED',
      'Approval request has already been REJECTED and cannot be resolved again.',
      { approvalStatus: currentStatus },
    );
  }

  if (
    DEFERRED_APPROVAL_STATUSES.has(currentStatus) ||
    DEFERRED_APPROVAL_STATUSES.has(targetStatus)
  ) {
    throw new ApprovalConflictError(
      'DEFERRED_STATE',
      `Approval transition from ${currentStatus} to ${targetStatus} is deferred and not enabled.`,
      { approvalStatus: currentStatus },
    );
  }

  throw new ApprovalConflictError(
    'INVALID_TRANSITION',
    `Approval request cannot transition from ${currentStatus} to ${targetStatus}.`,
    { approvalStatus: currentStatus },
  );
}

export function assertApprovalNotExpired(expiresAt: Date | null, dbNow: Date): void {
  if (expiresAt !== null && dbNow.getTime() >= expiresAt.getTime()) {
    throw new ApprovalConflictError(
      'APPROVAL_EXPIRED',
      'Approval request has expired and can no longer be approved or rejected.',
      { approvalStatus: ApprovalStatus.PENDING, expiresAt },
    );
  }
}

export function getApprovalDecisionEventType(targetStatus: ApprovalStatus): ApprovalEventType {
  if (targetStatus === ApprovalStatus.APPROVED) {
    return 'APPROVAL_APPROVED';
  }
  if (targetStatus === ApprovalStatus.REJECTED) {
    return 'APPROVAL_REJECTED';
  }

  throw new ApprovalConflictError(
    'DEFERRED_STATE',
    `No C4C decision audit event type is enabled for status ${targetStatus}.`,
    { approvalStatus: targetStatus },
  );
}
