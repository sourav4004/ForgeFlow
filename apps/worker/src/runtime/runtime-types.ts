import type { InputNodeConfig, OutputNodeConfig, TransformNodeConfig } from '@flowforge/contracts';
import type {
  ExecutionDetail,
  ExecutionEventRecord,
  ExecutionStatus,
  NodeExecutionDetail,
  Prisma,
} from '@flowforge/database';

export type SupportedRuntimeNodeType = 'INPUT' | 'TRANSFORM' | 'OUTPUT';

export type SupportedNodeConfig = InputNodeConfig | TransformNodeConfig | OutputNodeConfig;

export interface LinearWorkflowNodePlan<
  TType extends SupportedRuntimeNodeType = SupportedRuntimeNodeType,
  TConfig extends SupportedNodeConfig = SupportedNodeConfig,
> {
  readonly id: string;
  readonly type: TType;
  readonly config: TConfig;
}

export interface LinearWorkflowExecutionPlan {
  readonly inputNode: LinearWorkflowNodePlan<'INPUT', InputNodeConfig>;
  readonly transformNode: LinearWorkflowNodePlan<'TRANSFORM', TransformNodeConfig>;
  readonly outputNode: LinearWorkflowNodePlan<'OUTPUT', OutputNodeConfig>;
  readonly orderedNodes: readonly [
    LinearWorkflowNodePlan<'INPUT', InputNodeConfig>,
    LinearWorkflowNodePlan<'TRANSFORM', TransformNodeConfig>,
    LinearWorkflowNodePlan<'OUTPUT', OutputNodeConfig>,
  ];
}

export interface RuntimeLogger {
  info(message: string, meta?: Readonly<Record<string, unknown>>): void;
  error(message: string, meta?: Readonly<Record<string, unknown>>): void;
}

export interface NodeExecutionContext {
  readonly executionId: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly workerId: string;
  readonly nodeId: string;
  readonly executionInput: Prisma.JsonValue | null;
  readonly signal?: AbortSignal;
}

export interface ResolvedNodeInputs {
  readonly inputNodeId: string;
  readonly completedOutputs: ReadonlyMap<string, Prisma.JsonValue | null>;
}

/**
 * Deterministic internal node executor contract for Phase 3A runtime nodes.
 */
export interface NodeExecutor<TConfig extends SupportedNodeConfig = SupportedNodeConfig> {
  readonly nodeType: SupportedRuntimeNodeType;
  execute(
    context: NodeExecutionContext,
    configuration: TConfig,
    resolvedInputs: ResolvedNodeInputs,
  ): Prisma.JsonValue | Promise<Prisma.JsonValue>;
}

export type ExecutionAdmissionRejectionReason =
  | 'ALREADY_RUNNING'
  | 'ALREADY_TERMINAL'
  | 'DEFERRED_STATE'
  | 'INVALID_TRANSITION'
  | 'LEASE_CONFLICT';

export interface RunExecutionOptions {
  readonly leaseDurationMs?: number;
  readonly executionHeartbeatIntervalMs?: number;
  readonly maxHeartbeatTransientFailures?: number;
  readonly recoverExpiredLease?: boolean;
}

export interface ExecuteWorkflowCompletedResult {
  readonly outcome: 'completed';
  readonly execution: ExecutionDetail;
  readonly workflowVersionId: string;
  readonly executedNodeIds: readonly [string, string, string];
  readonly nodeCheckpoints: readonly [
    NodeExecutionDetail,
    NodeExecutionDetail,
    NodeExecutionDetail,
  ];
  readonly output: Prisma.JsonValue;
  readonly events: readonly ExecutionEventRecord[];
}

export interface ExecuteWorkflowRejectedAdmissionResult {
  readonly outcome: 'rejected_admission';
  readonly reason: ExecutionAdmissionRejectionReason;
  readonly executionId: string;
  readonly currentStatus: ExecutionStatus;
}

export type ExecuteWorkflowResult =
  ExecuteWorkflowCompletedResult | ExecuteWorkflowRejectedAdmissionResult;
