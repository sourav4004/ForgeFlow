import {
  assertValidExecutionTransition,
  ExecutionLifecycleRepository,
  ExecutionStatus,
  ExecutionTransitionConflictError,
  NodeExecutionConflictError,
  NodeExecutionRepository,
  ResourceNotFoundError,
  type ExecutionDetail,
  type NodeExecutionDetail,
  type Prisma,
  type PrismaClient,
} from '@flowforge/database';
import { planPhase3ALinearWorkflow } from './linear-graph-planner.js';
import { NodeExecutorRegistry } from './node-executors.js';
import {
  InvalidPublishedWorkflowError,
  RuntimePersistenceError,
  toSanitizedExecutionFailureInput,
  WorkflowRuntimeError,
} from './runtime-errors.js';
import {
  type ExecuteWorkflowResult,
  type LinearWorkflowExecutionPlan,
  type RuntimeLogger,
  type SupportedRuntimeNodeType,
} from './runtime-types.js';

export interface DeterministicWorkflowRunnerDependencies {
  readonly prisma: PrismaClient;
  readonly workerId: string;
  readonly lifecycleRepo?: ExecutionLifecycleRepository;
  readonly nodeRepo?: NodeExecutionRepository;
  readonly executorRegistry?: NodeExecutorRegistry;
  readonly logger?: RuntimeLogger;
}

const NOOP_LOGGER: RuntimeLogger = {
  info: () => undefined,
  error: () => undefined,
};

/**
 * Minimal Phase 3A deterministic workflow execution runner for published `INPUT -> TRANSFORM -> OUTPUT` workflows.
 *
 * SECURITY & ARCHITECTURE BOUNDARIES:
 * - Admits executions strictly through C4A's atomic `PENDING -> RUNNING` transition (`startExecution`).
 * - Competing concurrent callers lose admission cleanly (`rejected_admission`) and never run nodes.
 * - Loads ONLY the immutable `WorkflowVersion` pinned by `Execution.workflowVersionId` (never `draftGraph`).
 * - Executes pure deterministic node computation outside database transactions, using short C4A/C4B
 *   repository transactions strictly for state transitions, checkpoints, and `ExecutionEvent` appends.
 * - Does NOT implement durable `RUNNING` execution leases, crash-recovery supervisors, automatic retries,
 *   branching DAG scheduling, BullMQ queues, or external side-effect executors.
 */
export class DeterministicWorkflowRunner {
  private readonly prisma: PrismaClient;
  private readonly workerId: string;
  private readonly lifecycleRepo: ExecutionLifecycleRepository;
  private readonly nodeRepo: NodeExecutionRepository;
  private readonly executorRegistry: NodeExecutorRegistry;
  private readonly logger: RuntimeLogger;

  constructor(deps: DeterministicWorkflowRunnerDependencies) {
    this.prisma = deps.prisma;
    this.workerId = deps.workerId;
    this.lifecycleRepo = deps.lifecycleRepo ?? new ExecutionLifecycleRepository(deps.prisma);
    this.nodeRepo = deps.nodeRepo ?? new NodeExecutionRepository(deps.prisma);
    this.executorRegistry = deps.executorRegistry ?? new NodeExecutorRegistry();
    this.logger = deps.logger ?? NOOP_LOGGER;
  }

  /**
   * Executes one persisted `PENDING` execution end-to-end along the validated linear pipeline.
   */
  public async runExecution(executionId: string): Promise<ExecuteWorkflowResult> {
    if (typeof executionId !== 'string' || executionId.trim().length === 0) {
      throw new RuntimePersistenceError(
        'EXECUTION_LIFECYCLE_CONFLICT',
        'executionId must be a non-empty string.',
      );
    }

    const runtime = { workerId: this.workerId };

    // 1. Non-mutating preflight before admission: check current status, load pinned immutable
    //    WorkflowVersion, and verify Phase 3A graph validity before PENDING -> RUNNING.
    let preflightPlan: LinearWorkflowExecutionPlan | null = null;
    if (typeof this.lifecycleRepo.getExecutionLifecycleState === 'function') {
      let existingState: ExecutionDetail | null | undefined;
      try {
        existingState = await this.lifecycleRepo.getExecutionLifecycleState(executionId);
      } catch (error) {
        if (error instanceof ResourceNotFoundError) {
          throw new WorkflowRuntimeError('RESOURCE_NOT_FOUND', error.message, { cause: error });
        }
        throw toRuntimePersistenceError(error, 'EXECUTION_LIFECYCLE_CONFLICT');
      }

      if (existingState === null) {
        throw new WorkflowRuntimeError('RESOURCE_NOT_FOUND', 'Execution was not found.');
      }

      if (existingState !== undefined) {
        if (existingState.status !== ExecutionStatus.PENDING) {
          try {
            assertValidExecutionTransition(existingState.status, ExecutionStatus.RUNNING);
          } catch (error) {
            if (error instanceof ExecutionTransitionConflictError) {
              return {
                outcome: 'rejected_admission',
                reason: error.reason,
                executionId,
                currentStatus: error.currentStatus,
              };
            }
            throw toRuntimePersistenceError(error, 'EXECUTION_LIFECYCLE_CONFLICT');
          }
        }

        const preflightVersion = await this.loadPinnedWorkflowVersion({
          workflowVersionId: existingState.workflowVersionId,
          workflowId: existingState.workflowId,
          workspaceId: existingState.workspaceId,
        });
        preflightPlan = planPhase3ALinearWorkflow(preflightVersion.definition);
      }
    }

    // 2. Atomic C4A admission boundary: only one runner transitions PENDING -> RUNNING
    let startedExecution: ExecutionDetail;
    const recordedEvents = [];
    try {
      const startResult = await this.lifecycleRepo.startExecution(runtime, { executionId });
      startedExecution = startResult.execution;
      recordedEvents.push(startResult.event);
    } catch (error) {
      if (error instanceof ExecutionTransitionConflictError) {
        return {
          outcome: 'rejected_admission',
          reason: error.reason,
          executionId,
          currentStatus: error.currentStatus,
        };
      }
      if (error instanceof ResourceNotFoundError) {
        throw new WorkflowRuntimeError('RESOURCE_NOT_FOUND', error.message, { cause: error });
      }
      throw toRuntimePersistenceError(error, 'EXECUTION_LIFECYCLE_CONFLICT');
    }

    this.logger.info('Admitted workflow execution', {
      executionId: startedExecution.id,
      workflowVersionId: startedExecution.workflowVersionId,
      workerId: this.workerId,
    });

    let activeNodeId: string | null = null;
    let activeNodeAttemptStarted = false;

    try {
      // 3. Ensure pinned graph plan is ready (preflightPlan is reused when already computed)
      const plan =
        preflightPlan ??
        planPhase3ALinearWorkflow(
          (
            await this.loadPinnedWorkflowVersion({
              workflowVersionId: startedExecution.workflowVersionId,
              workflowId: startedExecution.workflowId,
              workspaceId: startedExecution.workspaceId,
            })
          ).definition,
        );

      // 4. Execution-local value map (strictly scoped to this invocation)
      const completedOutputs = new Map<string, Prisma.JsonValue | null>();
      const checkpoints: NodeExecutionDetail[] = [];

      for (const nodePlan of plan.orderedNodes) {
        activeNodeId = nodePlan.id;
        activeNodeAttemptStarted = false;

        // Short C4B transaction: start node attempt 1 (verifies parent Execution still RUNNING)
        const startedNode = await this.nodeRepo.startNodeAttempt(runtime, {
          executionId: startedExecution.id,
          nodeId: nodePlan.id,
        });
        activeNodeAttemptStarted = true;
        recordedEvents.push(startedNode.event);

        // Pure deterministic computation strictly OUTSIDE DB locks/transactions
        const executor = this.executorRegistry.getExecutor(
          nodePlan.type as SupportedRuntimeNodeType,
        );
        const computedOutput = executor.execute(
          {
            executionId: startedExecution.id,
            workspaceId: startedExecution.workspaceId,
            workflowId: startedExecution.workflowId,
            workflowVersionId: startedExecution.workflowVersionId,
            workerId: this.workerId,
            nodeId: nodePlan.id,
            executionInput: startedExecution.input,
          },
          nodePlan.config,
          {
            inputNodeId: plan.inputNode.id,
            completedOutputs,
          },
        );

        // Short C4B transaction: persist completed checkpoint
        const completedNode = await this.nodeRepo.completeNodeAttempt(runtime, {
          executionId: startedExecution.id,
          nodeId: nodePlan.id,
          expectedAttempt: startedNode.nodeExecution.attempt,
          output: computedOutput,
        });
        activeNodeAttemptStarted = false;
        activeNodeId = null;

        completedOutputs.set(nodePlan.id, completedNode.nodeExecution.output);
        checkpoints.push(completedNode.nodeExecution);
        recordedEvents.push(completedNode.event);
      }

      const finalOutput = completedOutputs.get(plan.outputNode.id);
      if (finalOutput === undefined) {
        throw new WorkflowRuntimeError(
          'TRANSFORM_EXECUTION_FAILED',
          'OUTPUT node completed without a computed result.',
        );
      }

      // 5. Short C4A transaction: finalize parent Execution as COMPLETED with real computed output
      const completedExec = await this.lifecycleRepo.completeExecution(runtime, {
        executionId: startedExecution.id,
        output: finalOutput,
      });
      recordedEvents.push(completedExec.event);

      this.logger.info('Completed workflow execution', {
        executionId: completedExec.execution.id,
        status: completedExec.execution.status,
      });

      return {
        outcome: 'completed',
        execution: completedExec.execution,
        workflowVersionId: startedExecution.workflowVersionId,
        executedNodeIds: [plan.inputNode.id, plan.transformNode.id, plan.outputNode.id],
        nodeCheckpoints: [checkpoints[0]!, checkpoints[1]!, checkpoints[2]!],
        output: completedExec.execution.output ?? finalOutput,
        events: recordedEvents,
      };
    } catch (primaryError) {
      await this.persistExecutionFailure(
        runtime,
        startedExecution.id,
        activeNodeId,
        activeNodeAttemptStarted,
        primaryError,
      );
      throw normalizePrimaryError(primaryError);
    }
  }

  private async loadPinnedWorkflowVersion(ref: {
    readonly workflowVersionId: string;
    readonly workflowId: string;
    readonly workspaceId: string;
  }): Promise<{ readonly id: string; readonly definition: Prisma.JsonValue }> {
    let pinnedVersion: { id: string; definition: Prisma.JsonValue } | null;
    try {
      pinnedVersion = await this.prisma.workflowVersion.findFirst({
        where: {
          id: ref.workflowVersionId,
          workflowId: ref.workflowId,
          workflow: {
            workspaceId: ref.workspaceId,
          },
        },
        select: {
          id: true,
          definition: true,
        },
      });
    } catch (error) {
      throw toRuntimePersistenceError(error, 'RUNTIME_PERSISTENCE_FAILED');
    }

    if (!pinnedVersion) {
      throw new InvalidPublishedWorkflowError(
        'Pinned published WorkflowVersion was not found for execution.',
      );
    }

    return pinnedVersion;
  }

  private async persistExecutionFailure(
    runtime: { readonly workerId: string },
    executionId: string,
    activeNodeId: string | null,
    activeNodeAttemptStarted: boolean,
    primaryError: unknown,
  ): Promise<void> {
    const failureInput = toSanitizedExecutionFailureInput(primaryError);
    this.logger.error('Workflow execution failed', {
      executionId,
      nodeId: activeNodeId,
      code: failureInput.code,
      message: failureInput.message,
    });

    if (activeNodeAttemptStarted && activeNodeId !== null) {
      try {
        await this.nodeRepo.failNodeAttempt(runtime, {
          executionId,
          nodeId: activeNodeId,
          expectedAttempt: 1,
          error: failureInput,
        });
      } catch (secondaryNodeError) {
        throw new RuntimePersistenceError(
          'RUNTIME_PERSISTENCE_FAILED',
          `Node failure persistence failed after error (${failureInput.code}): ${(secondaryNodeError as Error).message}`,
          { cause: primaryError, secondaryFailure: secondaryNodeError },
        );
      }
    }

    try {
      const currentState = await this.lifecycleRepo.getExecutionLifecycleState(executionId);
      if (currentState?.status === ExecutionStatus.RUNNING) {
        await this.lifecycleRepo.failExecution(runtime, {
          executionId,
          error: failureInput,
        });
      }
    } catch (secondaryExecError) {
      throw new RuntimePersistenceError(
        'RUNTIME_PERSISTENCE_FAILED',
        `Execution failure persistence failed after error (${failureInput.code}): ${(secondaryExecError as Error).message}`,
        { cause: primaryError, secondaryFailure: secondaryExecError },
      );
    }
  }
}

function normalizePrimaryError(error: unknown): WorkflowRuntimeError {
  if (error instanceof WorkflowRuntimeError) {
    return error;
  }
  if (error instanceof NodeExecutionConflictError) {
    return new RuntimePersistenceError('NODE_STATE_CONFLICT', error.message, { cause: error });
  }
  if (error instanceof ExecutionTransitionConflictError) {
    return new RuntimePersistenceError('EXECUTION_LIFECYCLE_CONFLICT', error.message, {
      cause: error,
    });
  }
  return toRuntimePersistenceError(error, 'RUNTIME_PERSISTENCE_FAILED');
}

function toRuntimePersistenceError(
  error: unknown,
  fallbackCode:
    'NODE_STATE_CONFLICT' | 'EXECUTION_LIFECYCLE_CONFLICT' | 'RUNTIME_PERSISTENCE_FAILED',
): RuntimePersistenceError {
  const message =
    error instanceof Error
      ? error.message
      : 'Unexpected persistence failure during workflow execution.';
  return new RuntimePersistenceError(fallbackCode, message, { cause: error });
}
