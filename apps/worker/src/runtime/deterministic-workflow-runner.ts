import {
  assertValidExecutionTransition,
  DEFAULT_EXECUTION_LEASE_DURATION_MS,
  ExecutionLifecycleRepository,
  ExecutionStatus,
  ExecutionTransitionConflictError,
  NodeExecutionConflictError,
  NodeExecutionRepository,
  NodeExecutionStatus,
  ResourceNotFoundError,
  type ExecutionDetail,
  type NodeExecutionDetail,
  type Prisma,
  type PrismaClient,
} from '@flowforge/database';
import { ExecutionLeaseHeartbeat } from './execution-lease-heartbeat.js';
import { planPhase3ALinearWorkflow } from './linear-graph-planner.js';
import { NodeExecutorRegistry } from './node-executors.js';
import {
  ExecutionLeaseLostError,
  InvalidPublishedWorkflowError,
  RuntimePersistenceError,
  toSanitizedExecutionFailureInput,
  WorkflowRuntimeError,
} from './runtime-errors.js';
import {
  type ExecuteWorkflowResult,
  type LinearWorkflowExecutionPlan,
  type RunExecutionOptions,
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
 * Deterministic workflow execution runner for published `INPUT -> TRANSFORM -> OUTPUT` workflows.
 *
 * SECURITY & ARCHITECTURE BOUNDARIES:
 * - Admits `PENDING` executions atomically through C4A `startExecution` (`PENDING -> RUNNING`).
 * - Optionally acquires DB-backed execution leases (`leaseDurationMs`) and recovers crashed workers
 *   whose lease expired (`recoverExpiredLease`) using persisted `NodeExecution` checkpoints.
 * - Competing concurrent callers with active unexpired leases lose admission cleanly (`rejected_admission`).
 * - Loads ONLY the immutable `WorkflowVersion` pinned by `Execution.workflowVersionId` (never `draftGraph`).
 * - Executes pure deterministic node computation outside database transactions.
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
   * Executes one persisted `PENDING` execution (or recovers an expired `RUNNING` execution lease
   * when `options.recoverExpiredLease` is enabled) along the validated linear pipeline.
   */
  public async runExecution(
    executionId: string,
    options?: RunExecutionOptions,
  ): Promise<ExecuteWorkflowResult> {
    if (typeof executionId !== 'string' || executionId.trim().length === 0) {
      throw new RuntimePersistenceError(
        'EXECUTION_LIFECYCLE_CONFLICT',
        'executionId must be a non-empty string.',
      );
    }

    const runtime = { workerId: this.workerId };
    const leaseDurationMs = options?.leaseDurationMs ?? DEFAULT_EXECUTION_LEASE_DURATION_MS;
    const recoverExpiredLease = options?.recoverExpiredLease === true;

    let preflightPlan: LinearWorkflowExecutionPlan | null = null;
    let initialStatus: ExecutionStatus = ExecutionStatus.PENDING;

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
        initialStatus = existingState.status;

        if (
          existingState.status !== ExecutionStatus.PENDING &&
          !(recoverExpiredLease && existingState.status === ExecutionStatus.RUNNING)
        ) {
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

    let startedExecution: ExecutionDetail;
    let activeLeaseToken: string;
    let recoveredFromExpiredLease = false;
    const recordedEvents = [];

    if (initialStatus === ExecutionStatus.RUNNING && recoverExpiredLease) {
      if (typeof this.lifecycleRepo.reclaimExpiredExecutionLease !== 'function') {
        return {
          outcome: 'rejected_admission',
          reason: 'ALREADY_RUNNING',
          executionId,
          currentStatus: ExecutionStatus.RUNNING,
        };
      }
      try {
        const reclaimResult = await this.lifecycleRepo.reclaimExpiredExecutionLease(runtime, {
          executionId,
          leaseDurationMs,
        });
        if (!reclaimResult.leaseToken) {
          throw new RuntimePersistenceError(
            'EXECUTION_LIFECYCLE_CONFLICT',
            'Reclaimed execution did not return a valid lease token.',
          );
        }
        startedExecution = reclaimResult.execution;
        activeLeaseToken = reclaimResult.leaseToken;
        recoveredFromExpiredLease = true;
        recordedEvents.push(reclaimResult.event);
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
    } else {
      try {
        const startResult = await this.lifecycleRepo.startExecution(runtime, {
          executionId,
          leaseDurationMs,
        });
        if (!startResult.leaseToken) {
          throw new RuntimePersistenceError(
            'EXECUTION_LIFECYCLE_CONFLICT',
            'Started execution did not return a valid lease token.',
          );
        }
        startedExecution = startResult.execution;
        activeLeaseToken = startResult.leaseToken;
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
    }

    this.logger.info(
      recoveredFromExpiredLease
        ? 'Recovered expired workflow execution lease'
        : 'Admitted workflow execution',
      {
        executionId: startedExecution.id,
        workflowVersionId: startedExecution.workflowVersionId,
        workerId: this.workerId,
      },
    );

    const heartbeat =
      typeof this.lifecycleRepo.renewExecutionLease === 'function'
        ? new ExecutionLeaseHeartbeat({
            lifecycleRepo: this.lifecycleRepo,
            runtime,
            executionId: startedExecution.id,
            leaseToken: activeLeaseToken,
            leaseDurationMs,
            ...(options?.executionHeartbeatIntervalMs !== undefined
              ? { heartbeatIntervalMs: options.executionHeartbeatIntervalMs }
              : {}),
            ...(options?.maxHeartbeatTransientFailures !== undefined
              ? { maxConsecutiveTransientFailures: options.maxHeartbeatTransientFailures }
              : {}),
            logger: this.logger,
          })
        : null;
    heartbeat?.start();

    let activeNodeId: string | null = null;
    let activeNodeAttemptNumber = 1;
    let activeNodeAttemptStarted = false;

    try {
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

      const existingCheckpoints = recoveredFromExpiredLease
        ? await this.loadExistingNodeCheckpoints(startedExecution.id)
        : new Map<string, NodeExecutionDetail>();

      const completedOutputs = new Map<string, Prisma.JsonValue | null>();
      const checkpoints: NodeExecutionDetail[] = [];

      for (const nodePlan of plan.orderedNodes) {
        heartbeat?.assertLeaseHeld();
        activeNodeId = nodePlan.id;
        activeNodeAttemptStarted = false;

        const existingNode = existingCheckpoints.get(nodePlan.id);
        if (existingNode?.status === NodeExecutionStatus.COMPLETED) {
          completedOutputs.set(nodePlan.id, existingNode.output);
          checkpoints.push(existingNode);
          activeNodeId = null;
          continue;
        }

        if (existingNode?.status === NodeExecutionStatus.RUNNING) {
          const failedPrevious = await this.nodeRepo.failNodeAttempt(runtime, {
            executionId: startedExecution.id,
            expectedExecutionLeaseToken: activeLeaseToken,
            nodeId: nodePlan.id,
            expectedAttempt: existingNode.attempt,
            error: {
              code: 'WORKER_LEASE_EXPIRED',
              message: 'Previous worker lease expired during node attempt.',
              retryable: true,
            },
          });
          recordedEvents.push(failedPrevious.event);

          const retried = await this.nodeRepo.beginNextNodeAttempt(runtime, {
            executionId: startedExecution.id,
            expectedExecutionLeaseToken: activeLeaseToken,
            nodeId: nodePlan.id,
            expectedFailedAttempt: existingNode.attempt,
          });
          activeNodeAttemptNumber = retried.nodeExecution.attempt;
          activeNodeAttemptStarted = true;
          recordedEvents.push(retried.event);
        } else if (existingNode?.status === NodeExecutionStatus.FAILED) {
          const retried = await this.nodeRepo.beginNextNodeAttempt(runtime, {
            executionId: startedExecution.id,
            expectedExecutionLeaseToken: activeLeaseToken,
            nodeId: nodePlan.id,
            expectedFailedAttempt: existingNode.attempt,
          });
          activeNodeAttemptNumber = retried.nodeExecution.attempt;
          activeNodeAttemptStarted = true;
          recordedEvents.push(retried.event);
        } else {
          const startedNode = await this.nodeRepo.startNodeAttempt(runtime, {
            executionId: startedExecution.id,
            expectedExecutionLeaseToken: activeLeaseToken,
            nodeId: nodePlan.id,
          });
          activeNodeAttemptNumber = startedNode.nodeExecution.attempt;
          activeNodeAttemptStarted = true;
          recordedEvents.push(startedNode.event);
        }

        const executor = this.executorRegistry.getExecutor(
          nodePlan.type as SupportedRuntimeNodeType,
        );
        const computedOutput = await executor.execute(
          {
            executionId: startedExecution.id,
            workspaceId: startedExecution.workspaceId,
            workflowId: startedExecution.workflowId,
            workflowVersionId: startedExecution.workflowVersionId,
            workerId: this.workerId,
            nodeId: nodePlan.id,
            executionInput: startedExecution.input,
            ...(heartbeat ? { signal: heartbeat.signal } : {}),
          },
          nodePlan.config,
          {
            inputNodeId: plan.inputNode.id,
            completedOutputs,
          },
        );

        heartbeat?.assertLeaseHeld();

        const completedNode = await this.nodeRepo.completeNodeAttempt(runtime, {
          executionId: startedExecution.id,
          expectedExecutionLeaseToken: activeLeaseToken,
          nodeId: nodePlan.id,
          expectedAttempt: activeNodeAttemptNumber,
          output: computedOutput,
        });
        activeNodeAttemptStarted = false;
        activeNodeId = null;

        completedOutputs.set(nodePlan.id, completedNode.nodeExecution.output);
        checkpoints.push(completedNode.nodeExecution);
        recordedEvents.push(completedNode.event);
      }

      heartbeat?.assertLeaseHeld();

      const finalOutput = completedOutputs.get(plan.outputNode.id);
      if (finalOutput === undefined) {
        throw new WorkflowRuntimeError(
          'TRANSFORM_EXECUTION_FAILED',
          'OUTPUT node completed without a computed result.',
        );
      }

      const completedExec = await this.lifecycleRepo.completeExecution(runtime, {
        executionId: startedExecution.id,
        expectedLeaseToken: activeLeaseToken,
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
      if (isLeaseConflictOrLost(primaryError) || heartbeat?.isLeaseLost()) {
        const leaseErr = heartbeat?.getLeaseLostError() ?? normalizePrimaryError(primaryError);
        throw leaseErr;
      }

      await this.persistExecutionFailure(
        runtime,
        startedExecution.id,
        activeNodeId,
        activeNodeAttemptNumber,
        activeNodeAttemptStarted,
        activeLeaseToken,
        heartbeat,
        primaryError,
      );
      throw normalizePrimaryError(primaryError);
    } finally {
      await heartbeat?.stop();
    }
  }

  private async loadExistingNodeCheckpoints(
    executionId: string,
  ): Promise<Map<string, NodeExecutionDetail>> {
    const map = new Map<string, NodeExecutionDetail>();
    if (typeof this.prisma?.nodeExecution?.findMany !== 'function') {
      return map;
    }

    const rows = await this.prisma.nodeExecution.findMany({
      where: { executionId },
      select: {
        id: true,
        executionId: true,
        nodeId: true,
        nodeType: true,
        status: true,
        attempt: true,
        startedAt: true,
        completedAt: true,
        createdAt: true,
        updatedAt: true,
        input: true,
        output: true,
        error: true,
      },
    });
    for (const row of rows) {
      map.set(row.nodeId, row);
    }
    return map;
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
    activeNodeAttemptNumber: number,
    activeNodeAttemptStarted: boolean,
    activeLeaseToken: string,
    heartbeat: ExecutionLeaseHeartbeat | null,
    primaryError: unknown,
  ): Promise<void> {
    if (heartbeat?.isLeaseLost()) {
      throw (
        heartbeat.getLeaseLostError() ??
        new ExecutionLeaseLostError('Execution lease lost prior to failure persistence.')
      );
    }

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
          expectedExecutionLeaseToken: activeLeaseToken,
          nodeId: activeNodeId,
          expectedAttempt: activeNodeAttemptNumber,
          error: failureInput,
        });
      } catch (secondaryNodeError) {
        if (isLeaseConflictOrLost(secondaryNodeError) || heartbeat?.isLeaseLost()) {
          throw (
            heartbeat?.getLeaseLostError() ??
            new ExecutionLeaseLostError(
              'Execution lease lost while persisting node failure checkpoint.',
              { cause: secondaryNodeError },
            )
          );
        }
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
        if (heartbeat?.isLeaseLost()) {
          throw (
            heartbeat.getLeaseLostError() ??
            new ExecutionLeaseLostError('Execution lease lost prior to failExecution.')
          );
        }
        await this.lifecycleRepo.failExecution(runtime, {
          executionId,
          expectedLeaseToken: activeLeaseToken,
          error: failureInput,
        });
      }
    } catch (secondaryExecError) {
      if (isLeaseConflictOrLost(secondaryExecError) || heartbeat?.isLeaseLost()) {
        throw (
          heartbeat?.getLeaseLostError() ??
          new ExecutionLeaseLostError(
            'Execution lease lost while persisting execution failure state.',
            { cause: secondaryExecError },
          )
        );
      }
      throw new RuntimePersistenceError(
        'RUNTIME_PERSISTENCE_FAILED',
        `Execution failure persistence failed after error (${failureInput.code}): ${(secondaryExecError as Error).message}`,
        { cause: primaryError, secondaryFailure: secondaryExecError },
      );
    }
  }
}

function isLeaseConflictOrLost(error: unknown): boolean {
  return (
    error instanceof ExecutionLeaseLostError ||
    (error instanceof ExecutionTransitionConflictError && error.reason === 'LEASE_CONFLICT') ||
    (error instanceof NodeExecutionConflictError && error.reason === 'LEASE_CONFLICT')
  );
}

function normalizePrimaryError(error: unknown): WorkflowRuntimeError {
  if (error instanceof WorkflowRuntimeError) {
    return error;
  }
  if (
    (error instanceof ExecutionTransitionConflictError && error.reason === 'LEASE_CONFLICT') ||
    (error instanceof NodeExecutionConflictError && error.reason === 'LEASE_CONFLICT')
  ) {
    return new ExecutionLeaseLostError(error.message, { cause: error });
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
