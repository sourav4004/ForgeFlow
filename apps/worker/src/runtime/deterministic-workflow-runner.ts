import { createHash } from 'node:crypto';
import {
  GROUNDED_ANSWER_JSON_SCHEMA,
  GroundedLlmNodeOutputSchema,
  LLM_DEFAULT_MAX_TOKENS,
  LlmInvocationResultSchema,
  RAG_RESOLVED_PROMPT_MAX_CHARS,
  type GroundedLlmNodeOutput,
  type LlmNodeConfig,
  type LlmPromptBinding,
  type RagNodeConfig,
} from '@flowforge/contracts';
import {
  assertValidExecutionTransition,
  DEFAULT_EXECUTION_LEASE_DURATION_MS,
  DocumentRetrievalRepository,
  ExecutionLifecycleRepository,
  ExecutionStatus,
  ExecutionTransitionConflictError,
  LlmInvocationConflictError,
  LlmInvocationRepository,
  LlmInvocationStatus,
  NodeExecutionConflictError,
  NodeExecutionRepository,
  NodeExecutionStatus,
  ResourceNotFoundError,
  serializeCanonicalJson,
  type ExecutionDetail,
  type NodeExecutionDetail,
  type Prisma,
  type PrismaClient,
} from '@flowforge/database';
import { DEFAULT_LLM_REQUEST_TIMEOUT_MS } from '../config/worker-config.js';
import {
  DEFAULT_EMBEDDING_TIMEOUT_MS,
  type EmbeddingProvider,
} from '../llm/gemini-embedding-provider.js';
import { LlmProviderError, type LlmProvider } from '../llm/llm-provider-types.js';
import { ExecutionLeaseHeartbeat } from './execution-lease-heartbeat.js';
import {
  buildEmptyRetrievalGroundedOutput,
  composeGroundedSystemInstruction,
  createPrismaGroundedSourceVerifier,
  parsePersistedRagCheckpoint,
  verifyGroundedAnswer,
  verifyGroundedRagCheckpointAgainstDatabase,
  verifyRecoveredGroundedLlmNodeOutput,
  type GroundedSourceVerifier,
} from './grounded-answer-verifier.js';
import { planLinearWorkflow } from './linear-graph-planner.js';
import { NodeExecutorRegistry } from './node-executors.js';
import { RagNodeExecutor } from './rag-node-executor.js';
import {
  ExecutionLeaseLostError,
  GroundedAnswerValidationError,
  InvalidNodeInputError,
  InvalidPublishedWorkflowError,
  LlmOutcomeUnknownError,
  LlmProviderNotConfiguredError,
  LlmProviderRequestError,
  MissingDataReferenceError,
  RuntimePersistenceError,
  toSanitizedExecutionFailureInput,
  WorkflowRuntimeError,
} from './runtime-errors.js';
import {
  type ExecuteWorkflowResult,
  type LinearWorkflowExecutionPlan,
  type LinearWorkflowNodePlan,
  type ResolvedNodeInputs,
  type RunExecutionOptions,
  type RuntimeLogger,
  type SupportedRuntimeNodeType,
} from './runtime-types.js';
import { cloneAndBoundJsonValue, resolveValueReference } from './value-resolver.js';

export interface DeterministicWorkflowRunnerDependencies {
  readonly prisma: PrismaClient;
  readonly workerId: string;
  readonly lifecycleRepo?: ExecutionLifecycleRepository;
  readonly nodeRepo?: NodeExecutionRepository;
  readonly llmInvocationRepo?: LlmInvocationRepository;
  readonly llmProvider?: LlmProvider | null;
  readonly llmRequestTimeoutMs?: number;
  readonly retrievalRepo?: Pick<DocumentRetrievalRepository, 'searchSimilarChunks'>;
  readonly embeddingProvider?: EmbeddingProvider | null;
  readonly embeddingRequestTimeoutMs?: number;
  readonly groundedSourceVerifier?: GroundedSourceVerifier | null;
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
  private readonly llmInvocationRepo: LlmInvocationRepository;
  private readonly llmProvider: LlmProvider | null;
  private readonly llmRequestTimeoutMs: number;
  private readonly ragExecutor: RagNodeExecutor;
  private readonly groundedSourceVerifier: GroundedSourceVerifier | null;
  private readonly executorRegistry: NodeExecutorRegistry;
  private readonly logger: RuntimeLogger;

  constructor(deps: DeterministicWorkflowRunnerDependencies) {
    this.prisma = deps.prisma;
    this.workerId = deps.workerId;
    this.lifecycleRepo = deps.lifecycleRepo ?? new ExecutionLifecycleRepository(deps.prisma);
    this.nodeRepo = deps.nodeRepo ?? new NodeExecutionRepository(deps.prisma);
    this.llmInvocationRepo = deps.llmInvocationRepo ?? new LlmInvocationRepository(deps.prisma);
    this.llmProvider = deps.llmProvider ?? null;
    this.llmRequestTimeoutMs = deps.llmRequestTimeoutMs ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS;
    this.ragExecutor = new RagNodeExecutor({
      retrievalRepo: deps.retrievalRepo ?? new DocumentRetrievalRepository(deps.prisma),
      embeddingProvider: deps.embeddingProvider ?? null,
      embeddingRequestTimeoutMs: deps.embeddingRequestTimeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS,
    });
    this.groundedSourceVerifier =
      deps.groundedSourceVerifier !== undefined
        ? deps.groundedSourceVerifier
        : createPrismaGroundedSourceVerifier(deps.prisma);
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

        try {
          const preflightVersion = await this.loadPinnedWorkflowVersion({
            workflowVersionId: existingState.workflowVersionId,
            workflowId: existingState.workflowId,
            workspaceId: existingState.workspaceId,
          });
          preflightPlan = planLinearWorkflow(preflightVersion.definition);
        } catch (preflightError) {
          if (
            existingState.status === ExecutionStatus.PENDING &&
            isDeterministicPreflightError(preflightError)
          ) {
            const rejectedOutcome = await this.persistPendingPreflightRejection(
              runtime,
              executionId,
              preflightError,
            );
            if (rejectedOutcome !== null) {
              return rejectedOutcome;
            }
          }
          throw preflightError;
        }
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
        planLinearWorkflow(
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
      const isGroundedAnswerWorkflow =
        plan.ragNode !== undefined && plan.llmNode?.config.responseMode === 'grounded_rag_answer';

      for (const nodePlan of plan.orderedNodes) {
        heartbeat?.assertLeaseHeld();
        activeNodeId = nodePlan.id;
        activeNodeAttemptStarted = false;

        const existingNode = existingCheckpoints.get(nodePlan.id);
        if (existingNode?.status === NodeExecutionStatus.COMPLETED) {
          if (isGroundedAnswerWorkflow) {
            const skipUpstreamCheckForUncertainLlm =
              (nodePlan.type === 'INPUT' ||
                nodePlan.type === 'RAG' ||
                nodePlan.type === 'TRANSFORM') &&
              plan.llmNode !== undefined &&
              existingCheckpoints.get(plan.llmNode.id)?.status !== NodeExecutionStatus.COMPLETED &&
              (await this.hasUncertainLlmInvocation(startedExecution.id, plan.llmNode.id));
            if (!skipUpstreamCheckForUncertainLlm) {
              await this.verifyRecoveredCompletedNodeCheckpoint({
                runtime,
                activeLeaseToken,
                workspaceId: startedExecution.workspaceId,
                workflowId: startedExecution.workflowId,
                workflowVersionId: startedExecution.workflowVersionId,
                executionId: startedExecution.id,
                executionInput: startedExecution.input,
                plan,
                nodePlan,
                recoveredOutput: existingNode.output,
                completedOutputs,
                ...(heartbeat ? { signal: heartbeat.signal } : {}),
              });
            }
          }
          completedOutputs.set(nodePlan.id, existingNode.output);
          checkpoints.push(existingNode);
          activeNodeId = null;
          continue;
        }

        let activeNodeExecutionId: string;
        if (existingNode?.status === NodeExecutionStatus.RUNNING) {
          if (nodePlan.type === 'LLM') {
            // Reclaiming an expired lease while an LLM node was RUNNING must NEVER automatically
            // start a second attempt if an external request may already have been sent.
            activeNodeAttemptNumber = existingNode.attempt;
            activeNodeAttemptStarted = true;
            activeNodeExecutionId = existingNode.id;
          } else {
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
            activeNodeExecutionId = retried.nodeExecution.id;
            recordedEvents.push(retried.event);
          }
        } else if (existingNode?.status === NodeExecutionStatus.FAILED) {
          if (nodePlan.type === 'LLM') {
            throw new LlmOutcomeUnknownError(
              'LLM node already reached FAILED on an earlier attempt and will not be automatically retried. Start a new execution for an intentional model call.',
            );
          }
          const retried = await this.nodeRepo.beginNextNodeAttempt(runtime, {
            executionId: startedExecution.id,
            expectedExecutionLeaseToken: activeLeaseToken,
            nodeId: nodePlan.id,
            expectedFailedAttempt: existingNode.attempt,
          });
          activeNodeAttemptNumber = retried.nodeExecution.attempt;
          activeNodeAttemptStarted = true;
          activeNodeExecutionId = retried.nodeExecution.id;
          recordedEvents.push(retried.event);
        } else {
          const startedNode = await this.nodeRepo.startNodeAttempt(runtime, {
            executionId: startedExecution.id,
            expectedExecutionLeaseToken: activeLeaseToken,
            nodeId: nodePlan.id,
          });
          activeNodeAttemptNumber = startedNode.nodeExecution.attempt;
          activeNodeAttemptStarted = true;
          activeNodeExecutionId = startedNode.nodeExecution.id;
          recordedEvents.push(startedNode.event);
        }

        let computedOutput: Prisma.JsonValue;
        if (nodePlan.type === 'LLM') {
          const llmOutcome = await this.executeLlmNode({
            runtime,
            executionId: startedExecution.id,
            workspaceId: startedExecution.workspaceId,
            workflowId: startedExecution.workflowId,
            workflowVersionId: startedExecution.workflowVersionId,
            executionInput: startedExecution.input,
            activeLeaseToken,
            nodeId: nodePlan.id,
            nodeExecutionId: activeNodeExecutionId,
            nodeAttempt: activeNodeAttemptNumber,
            config: nodePlan.config as LlmNodeConfig,
            resolvedInputs: {
              inputNodeId: plan.inputNode.id,
              completedOutputs,
            },
            heartbeat,
            isGroundedRagWorkflow: plan.ragNode !== undefined,
            plan,
          });
          computedOutput = llmOutcome.output;
          recordedEvents.push(...llmOutcome.events);
        } else if (nodePlan.type === 'RAG') {
          computedOutput = await this.ragExecutor.execute(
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
            nodePlan.config as RagNodeConfig,
            {
              inputNodeId: plan.inputNode.id,
              completedOutputs,
            },
          );
        } else {
          const executor = this.executorRegistry.getExecutor(
            nodePlan.type as SupportedRuntimeNodeType,
          );
          computedOutput = await executor.execute(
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
        }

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
        executedNodeIds: plan.orderedNodes.map((n) => n.id),
        nodeCheckpoints: checkpoints,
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

  private async executeLlmNode(params: {
    readonly runtime: { readonly workerId: string };
    readonly executionId: string;
    readonly workspaceId: string;
    readonly workflowId: string;
    readonly workflowVersionId: string;
    readonly executionInput: Prisma.JsonValue | null;
    readonly activeLeaseToken: string;
    readonly nodeId: string;
    readonly nodeExecutionId: string;
    readonly nodeAttempt: number;
    readonly config: LlmNodeConfig;
    readonly resolvedInputs: ResolvedNodeInputs;
    readonly heartbeat: ExecutionLeaseHeartbeat | null;
    readonly isGroundedRagWorkflow: boolean;
    readonly plan: LinearWorkflowExecutionPlan;
  }): Promise<{
    readonly output: Prisma.JsonValue;
    readonly events: readonly Awaited<
      ReturnType<LlmInvocationRepository['beginInvocation']>
    >['event'][];
  }> {
    const events: Awaited<ReturnType<LlmInvocationRepository['beginInvocation']>>['event'][] = [];
    const isGroundedMode =
      params.isGroundedRagWorkflow && params.config.responseMode === 'grounded_rag_answer';
    const ragNodeId = params.plan.ragNode?.id;

    const existingInvocation = await this.llmInvocationRepo.getInvocationForNode(
      params.executionId,
      params.nodeId,
    );

    if (existingInvocation !== null) {
      // Preserve uncertain/failed invocation handling BEFORE any checkpoint verification.
      if (existingInvocation.status === LlmInvocationStatus.REQUEST_STARTED) {
        const unknownErr = new LlmOutcomeUnknownError(
          'Previous worker lost its lease or crashed after LLM invocation started. Provider completion cannot be determined, so the request was NOT automatically repeated. Start a new execution for an intentional model call.',
        );
        await this.llmInvocationRepo.markInvocationOutcomeUnknown(params.runtime, {
          executionId: params.executionId,
          expectedExecutionLeaseToken: params.activeLeaseToken,
          nodeId: params.nodeId,
          error: toSanitizedExecutionFailureInput(unknownErr),
        });
        throw unknownErr;
      }

      if (existingInvocation.status === LlmInvocationStatus.OUTCOME_UNKNOWN) {
        throw new LlmOutcomeUnknownError(
          'LLM provider outcome for this execution is unknown; automatic replay is disabled to prevent duplicate charges.',
        );
      }

      if (existingInvocation.status === LlmInvocationStatus.FAILED) {
        throw new LlmProviderRequestError(
          'LLM invocation already failed for this execution and will not be automatically retried.',
        );
      }

      if (
        existingInvocation.status === LlmInvocationStatus.RESPONSE_STORED &&
        existingInvocation.response !== null
      ) {
        const parsedStored = LlmInvocationResultSchema.safeParse(existingInvocation.response);
        if (!parsedStored.success) {
          throw new LlmOutcomeUnknownError(
            'Stored LLM invocation response failed schema validation; automatic replay is disabled.',
          );
        }
        let recoveredOutput: Prisma.JsonValue = parsedStored.data;
        if (isGroundedMode && ragNodeId !== undefined) {
          const ragCheckpoint = parsePersistedRagCheckpoint(
            params.resolvedInputs.completedOutputs.get(ragNodeId),
          );
          await verifyGroundedRagCheckpointAgainstDatabase({
            workspaceId: params.workspaceId,
            ragCheckpoint,
            verifier: this.groundedSourceVerifier,
          });
          await this.verifyRecoveredTransformConsistency({
            workspaceId: params.workspaceId,
            workflowId: params.workflowId,
            workflowVersionId: params.workflowVersionId,
            executionId: params.executionId,
            executionInput: params.executionInput,
            plan: params.plan,
            completedOutputs: params.resolvedInputs.completedOutputs,
            ...(params.heartbeat ? { signal: params.heartbeat.signal } : {}),
          });
          const verified = verifyGroundedAnswer(parsedStored.data.text, ragCheckpoint);
          recoveredOutput = GroundedLlmNodeOutputSchema.parse({
            ...parsedStored.data,
            text: verified.answer,
            grounded: verified,
          });
        }
        const completed = await this.llmInvocationRepo.completeInvocation(params.runtime, {
          executionId: params.executionId,
          expectedExecutionLeaseToken: params.activeLeaseToken,
          nodeId: params.nodeId,
        });
        events.push(completed.event);
        return {
          output: cloneAndBoundJsonValue(recoveredOutput, `node '${params.nodeId}' output`),
          events,
        };
      }

      if (
        existingInvocation.status === LlmInvocationStatus.COMPLETED &&
        existingInvocation.response !== null
      ) {
        if (isGroundedMode && ragNodeId !== undefined) {
          const parsedStored = LlmInvocationResultSchema.safeParse(existingInvocation.response);
          if (!parsedStored.success) {
            throw new GroundedAnswerValidationError(
              'SCHEMA_INVALID',
              'Stored grounded LLM invocation response failed schema validation.',
            );
          }
          const ragCheckpoint = parsePersistedRagCheckpoint(
            params.resolvedInputs.completedOutputs.get(ragNodeId),
          );
          await verifyGroundedRagCheckpointAgainstDatabase({
            workspaceId: params.workspaceId,
            ragCheckpoint,
            verifier: this.groundedSourceVerifier,
          });
          await this.verifyRecoveredTransformConsistency({
            workspaceId: params.workspaceId,
            workflowId: params.workflowId,
            workflowVersionId: params.workflowVersionId,
            executionId: params.executionId,
            executionInput: params.executionInput,
            plan: params.plan,
            completedOutputs: params.resolvedInputs.completedOutputs,
            ...(params.heartbeat ? { signal: params.heartbeat.signal } : {}),
          });
          const verified = verifyGroundedAnswer(parsedStored.data.text, ragCheckpoint);
          const groundedOutput = GroundedLlmNodeOutputSchema.parse({
            ...parsedStored.data,
            text: verified.answer,
            grounded: verified,
          });
          return {
            output: cloneAndBoundJsonValue(groundedOutput, `node '${params.nodeId}' output`),
            events,
          };
        }
        return {
          output: cloneAndBoundJsonValue(
            existingInvocation.response,
            `node '${params.nodeId}' output`,
          ),
          events,
        };
      }

      throw new LlmProviderRequestError(
        'LLM invocation already exists in a non-recoverable state and will not be automatically retried.',
      );
    }

    // For fresh grounded invocations: validate ALL included RAG chunks, authoritative content,
    // metadata, assembled context, and TRANSFORM prompt strictly BEFORE beginInvocation() or generateText().
    const ragCheckpoint =
      isGroundedMode && ragNodeId !== undefined
        ? parsePersistedRagCheckpoint(params.resolvedInputs.completedOutputs.get(ragNodeId))
        : null;

    if (isGroundedMode && ragCheckpoint !== null) {
      await verifyGroundedRagCheckpointAgainstDatabase({
        workspaceId: params.workspaceId,
        ragCheckpoint,
        verifier: this.groundedSourceVerifier,
      });
      await this.verifyRecoveredTransformConsistency({
        workspaceId: params.workspaceId,
        workflowId: params.workflowId,
        workflowVersionId: params.workflowVersionId,
        executionId: params.executionId,
        executionInput: params.executionInput,
        plan: params.plan,
        completedOutputs: params.resolvedInputs.completedOutputs,
        ...(params.heartbeat ? { signal: params.heartbeat.signal } : {}),
      });

      // Empty retrieval deterministically short-circuits to INSUFFICIENT_EVIDENCE with
      // zero LLM invocation rows and zero external provider calls.
      if (ragCheckpoint.isEmpty) {
        const emptyOutput = buildEmptyRetrievalGroundedOutput(params.config.provider);
        return {
          output: cloneAndBoundJsonValue(emptyOutput, `node '${params.nodeId}' output`),
          events,
        };
      }
    }

    if (!this.llmProvider || this.llmProvider.provider !== params.config.provider) {
      throw new LlmProviderNotConfiguredError(
        `LLM provider '${params.config.provider}' is not configured on this worker. Set GEMINI_API_KEY and GEMINI_MODEL in the worker environment.`,
      );
    }

    const promptText = resolveLlmPromptText(params.config.prompt, params.resolvedInputs);
    if (params.isGroundedRagWorkflow && promptText.length > RAG_RESOLVED_PROMPT_MAX_CHARS) {
      throw new InvalidNodeInputError(
        `Resolved grounded RAG prompt length (${promptText.length}) exceeds maximum of ${RAG_RESOLVED_PROMPT_MAX_CHARS} characters.`,
      );
    }
    const effectiveSystemInstruction =
      isGroundedMode && ragCheckpoint !== null
        ? composeGroundedSystemInstruction(
            ragCheckpoint.chunks.length,
            params.config.systemInstruction,
          )
        : params.config.systemInstruction;
    const maxOutputTokens = params.config.maxTokens ?? LLM_DEFAULT_MAX_TOKENS;
    const requestFingerprint = computeLlmRequestFingerprint({
      provider: params.config.provider,
      model: this.llmProvider.model,
      systemInstruction: effectiveSystemInstruction,
      prompt: promptText,
      maxOutputTokens,
    });

    const begun = await this.llmInvocationRepo.beginInvocation(params.runtime, {
      executionId: params.executionId,
      expectedExecutionLeaseToken: params.activeLeaseToken,
      nodeExecutionId: params.nodeExecutionId,
      nodeId: params.nodeId,
      nodeAttempt: params.nodeAttempt,
      provider: params.config.provider,
      model: this.llmProvider.model,
      requestFingerprint,
    });
    events.push(begun.event);

    let providerResponse;
    try {
      providerResponse = await this.llmProvider.generateText({
        model: this.llmProvider.model,
        prompt: promptText,
        ...(effectiveSystemInstruction !== undefined
          ? { systemInstruction: effectiveSystemInstruction }
          : {}),
        maxOutputTokens,
        timeoutMs: this.llmRequestTimeoutMs,
        ...(params.heartbeat ? { signal: params.heartbeat.signal } : {}),
        ...(isGroundedMode
          ? {
              responseFormat: {
                type: 'json_schema' as const,
                schema: GROUNDED_ANSWER_JSON_SCHEMA,
              },
            }
          : {}),
      });
    } catch (providerError) {
      if (params.heartbeat?.isLeaseLost() || isLeaseConflictOrLost(providerError)) {
        throw (
          params.heartbeat?.getLeaseLostError() ??
          new ExecutionLeaseLostError('Execution lease lost during external LLM request.', {
            cause: providerError,
          })
        );
      }

      if (providerError instanceof LlmProviderError) {
        if (providerError.classification === 'confirmed_failure') {
          const failureError = new LlmProviderRequestError(providerError.message, {
            providerCode: providerError.code,
            ...(providerError.httpStatus !== undefined
              ? { httpStatus: providerError.httpStatus }
              : {}),
            cause: providerError,
          });
          await this.llmInvocationRepo.markInvocationFailed(params.runtime, {
            executionId: params.executionId,
            expectedExecutionLeaseToken: params.activeLeaseToken,
            nodeId: params.nodeId,
            error: toSanitizedExecutionFailureInput(failureError),
          });
          throw failureError;
        }

        const ambiguousError = new LlmOutcomeUnknownError(providerError.message, {
          providerCode: providerError.code,
          cause: providerError,
        });
        await this.llmInvocationRepo.markInvocationOutcomeUnknown(params.runtime, {
          executionId: params.executionId,
          expectedExecutionLeaseToken: params.activeLeaseToken,
          nodeId: params.nodeId,
          error: toSanitizedExecutionFailureInput(ambiguousError),
        });
        throw ambiguousError;
      }

      const unexpectedAmbiguous = new LlmOutcomeUnknownError(
        'Unexpected error during external LLM request; provider completion could not be determined.',
        { cause: providerError },
      );
      await this.llmInvocationRepo.markInvocationOutcomeUnknown(params.runtime, {
        executionId: params.executionId,
        expectedExecutionLeaseToken: params.activeLeaseToken,
        nodeId: params.nodeId,
        error: toSanitizedExecutionFailureInput(unexpectedAmbiguous),
      });
      throw unexpectedAmbiguous;
    }

    params.heartbeat?.assertLeaseHeld();

    const parsedResponse = LlmInvocationResultSchema.safeParse(providerResponse);
    if (!parsedResponse.success) {
      const invalidErr = new LlmOutcomeUnknownError(
        'LLM provider returned a response that failed result schema validation; invocation recorded as OUTCOME_UNKNOWN.',
      );
      await this.llmInvocationRepo.markInvocationOutcomeUnknown(params.runtime, {
        executionId: params.executionId,
        expectedExecutionLeaseToken: params.activeLeaseToken,
        nodeId: params.nodeId,
        error: toSanitizedExecutionFailureInput(invalidErr),
      });
      throw invalidErr;
    }

    let finalNodeOutput: Prisma.JsonValue = parsedResponse.data;
    if (isGroundedMode && ragCheckpoint !== null) {
      let groundedOutput: GroundedLlmNodeOutput;
      try {
        // Post-response citation membership verification + authoritative metadata resolution.
        const verified = verifyGroundedAnswer(parsedResponse.data.text, ragCheckpoint);
        groundedOutput = GroundedLlmNodeOutputSchema.parse({
          ...parsedResponse.data,
          text: verified.answer,
          grounded: verified,
        });
      } catch (validationError) {
        if (validationError instanceof GroundedAnswerValidationError) {
          await this.llmInvocationRepo.markInvocationFailed(params.runtime, {
            executionId: params.executionId,
            expectedExecutionLeaseToken: params.activeLeaseToken,
            nodeId: params.nodeId,
            error: toSanitizedExecutionFailureInput(validationError),
          });
        }
        throw validationError;
      }
      finalNodeOutput = groundedOutput;
    }

    const stored = await this.llmInvocationRepo.recordInvocationResponse(params.runtime, {
      executionId: params.executionId,
      expectedExecutionLeaseToken: params.activeLeaseToken,
      nodeId: params.nodeId,
      providerResponseId: parsedResponse.data.interactionId ?? null,
      response: parsedResponse.data,
    });
    events.push(stored.event);

    const completed = await this.llmInvocationRepo.completeInvocation(params.runtime, {
      executionId: params.executionId,
      expectedExecutionLeaseToken: params.activeLeaseToken,
      nodeId: params.nodeId,
    });
    events.push(completed.event);

    return {
      output: cloneAndBoundJsonValue(finalNodeOutput, `node '${params.nodeId}' output`),
      events,
    };
  }

  private async hasUncertainLlmInvocation(executionId: string, nodeId: string): Promise<boolean> {
    if (typeof this.llmInvocationRepo?.getInvocationForNode !== 'function') {
      return false;
    }
    const existing = await this.llmInvocationRepo.getInvocationForNode(executionId, nodeId);
    return (
      existing?.status === LlmInvocationStatus.REQUEST_STARTED ||
      existing?.status === LlmInvocationStatus.OUTCOME_UNKNOWN
    );
  }

  private async verifyRecoveredTransformConsistency(params: {
    readonly workspaceId: string;
    readonly workflowId: string;
    readonly workflowVersionId: string;
    readonly executionId: string;
    readonly executionInput: Prisma.JsonValue | null;
    readonly plan: LinearWorkflowExecutionPlan;
    readonly completedOutputs: ReadonlyMap<string, Prisma.JsonValue | null>;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    const transformNode = params.plan.transformNode;
    if (!transformNode) {
      return;
    }

    const persistedTransformOutput = params.completedOutputs.get(transformNode.id);
    if (persistedTransformOutput === undefined) {
      throw new GroundedAnswerValidationError(
        'TRANSFORM_INTEGRITY_MISMATCH',
        'Recovered TRANSFORM output is missing for grounded workflow verification.',
      );
    }

    const txExecutor = this.executorRegistry.getExecutor('TRANSFORM');
    const expectedTransformOutput = await txExecutor.execute(
      {
        executionId: params.executionId,
        workspaceId: params.workspaceId,
        workflowId: params.workflowId,
        workflowVersionId: params.workflowVersionId,
        workerId: this.workerId,
        nodeId: transformNode.id,
        executionInput: params.executionInput,
        ...(params.signal ? { signal: params.signal } : {}),
      },
      transformNode.config,
      {
        inputNodeId: params.plan.inputNode.id,
        completedOutputs: params.completedOutputs,
      },
    );

    if (
      serializeCanonicalJson(persistedTransformOutput) !==
      serializeCanonicalJson(expectedTransformOutput)
    ) {
      throw new GroundedAnswerValidationError(
        'TRANSFORM_INTEGRITY_MISMATCH',
        'Recovered TRANSFORM prompt does not match authoritative workflow inputs and verified RAG context.',
      );
    }
  }

  private async verifyRecoveredCompletedNodeCheckpoint(params: {
    readonly runtime: { readonly workerId: string };
    readonly activeLeaseToken: string;
    readonly workspaceId: string;
    readonly workflowId: string;
    readonly workflowVersionId: string;
    readonly executionId: string;
    readonly executionInput: Prisma.JsonValue | null;
    readonly plan: LinearWorkflowExecutionPlan;
    readonly nodePlan: LinearWorkflowNodePlan;
    readonly recoveredOutput: Prisma.JsonValue | null;
    readonly completedOutputs: ReadonlyMap<string, Prisma.JsonValue | null>;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    if (params.nodePlan.type === 'INPUT') {
      const inputExecutor = this.executorRegistry.getExecutor('INPUT');
      const expectedInput = await inputExecutor.execute(
        {
          executionId: params.executionId,
          workspaceId: params.workspaceId,
          workflowId: params.workflowId,
          workflowVersionId: params.workflowVersionId,
          workerId: this.workerId,
          nodeId: params.nodePlan.id,
          executionInput: params.executionInput,
          ...(params.signal ? { signal: params.signal } : {}),
        },
        params.nodePlan.config,
        {
          inputNodeId: params.plan.inputNode.id,
          completedOutputs: params.completedOutputs,
        },
      );
      if (
        serializeCanonicalJson(params.recoveredOutput) !== serializeCanonicalJson(expectedInput)
      ) {
        throw new GroundedAnswerValidationError(
          'SCHEMA_INVALID',
          'Recovered INPUT checkpoint does not match authoritative execution input.',
        );
      }
      return;
    }

    if (params.nodePlan.type === 'RAG') {
      const ragCheckpoint = parsePersistedRagCheckpoint(params.recoveredOutput);
      await verifyGroundedRagCheckpointAgainstDatabase({
        workspaceId: params.workspaceId,
        ragCheckpoint,
        verifier: this.groundedSourceVerifier,
      });
      return;
    }

    if (params.nodePlan.type === 'TRANSFORM') {
      const tempOutputs = new Map(params.completedOutputs);
      tempOutputs.set(params.nodePlan.id, params.recoveredOutput);
      await this.verifyRecoveredTransformConsistency({
        workspaceId: params.workspaceId,
        workflowId: params.workflowId,
        workflowVersionId: params.workflowVersionId,
        executionId: params.executionId,
        executionInput: params.executionInput,
        plan: params.plan,
        completedOutputs: tempOutputs,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      return;
    }

    if (params.nodePlan.type === 'LLM' && params.plan.ragNode !== undefined) {
      const ragCheckpoint = parsePersistedRagCheckpoint(
        params.completedOutputs.get(params.plan.ragNode.id),
      );
      const verifiedLlmOutput = verifyRecoveredGroundedLlmNodeOutput(
        params.recoveredOutput,
        ragCheckpoint,
      );
      const llmConfig = params.nodePlan.config as LlmNodeConfig;

      if (typeof this.llmInvocationRepo?.getInvocationForNode !== 'function') {
        throw new GroundedAnswerValidationError(
          'SOURCE_INTEGRITY_MISMATCH',
          'Durable LLM invocation repository is unavailable for grounded recovery verification.',
        );
      }

      const existingInvocation = await this.llmInvocationRepo.getInvocationForNode(
        params.executionId,
        params.nodePlan.id,
      );

      if (existingInvocation !== null) {
        if (existingInvocation.status === LlmInvocationStatus.REQUEST_STARTED) {
          const unknownErr = new LlmOutcomeUnknownError(
            'Recovered grounded LLM checkpoint conflicts with an in-flight REQUEST_STARTED invocation; provider completion cannot be determined and the request was NOT automatically repeated.',
          );
          if (typeof this.llmInvocationRepo.markInvocationOutcomeUnknown === 'function') {
            await this.llmInvocationRepo.markInvocationOutcomeUnknown(params.runtime, {
              executionId: params.executionId,
              expectedExecutionLeaseToken: params.activeLeaseToken,
              nodeId: params.nodePlan.id,
              error: toSanitizedExecutionFailureInput(unknownErr),
            });
          }
          throw unknownErr;
        }
        if (existingInvocation.status === LlmInvocationStatus.OUTCOME_UNKNOWN) {
          throw new LlmOutcomeUnknownError(
            'LLM provider outcome for this execution is unknown; automatic replay is disabled to prevent duplicate charges.',
          );
        }
      }

      if (ragCheckpoint.isEmpty) {
        if (existingInvocation !== null) {
          throw new GroundedAnswerValidationError(
            'SOURCE_INTEGRITY_MISMATCH',
            'Empty-retrieval grounded LLM checkpoint must not have a durable invocation record.',
          );
        }
        const expectedEmptyOutput = buildEmptyRetrievalGroundedOutput(llmConfig.provider);
        if (
          serializeCanonicalJson(verifiedLlmOutput) !== serializeCanonicalJson(expectedEmptyOutput)
        ) {
          throw new GroundedAnswerValidationError(
            'SOURCE_INTEGRITY_MISMATCH',
            'Recovered empty-retrieval grounded LLM checkpoint does not match deterministic output.',
          );
        }
        return;
      }

      if (existingInvocation === null) {
        throw new GroundedAnswerValidationError(
          'SOURCE_INTEGRITY_MISMATCH',
          'Completed grounded LLM checkpoint is missing its durable invocation record.',
        );
      }

      switch (existingInvocation.status) {
        case LlmInvocationStatus.COMPLETED:
          break;
        case LlmInvocationStatus.FAILED:
          throw new GroundedAnswerValidationError(
            'SOURCE_INTEGRITY_MISMATCH',
            'Completed grounded LLM checkpoint conflicts with a FAILED durable invocation record.',
          );
        case LlmInvocationStatus.RESPONSE_STORED:
          throw new GroundedAnswerValidationError(
            'SOURCE_INTEGRITY_MISMATCH',
            'Completed grounded LLM checkpoint conflicts with an incomplete RESPONSE_STORED invocation state.',
          );
        default:
          throw new GroundedAnswerValidationError(
            'SOURCE_INTEGRITY_MISMATCH',
            'Completed grounded LLM checkpoint has an invalid durable invocation lifecycle state.',
          );
      }

      if (existingInvocation.response === null) {
        throw new GroundedAnswerValidationError(
          'SCHEMA_INVALID',
          'Completed durable LLM invocation is missing its stored response.',
        );
      }

      const parsedStored = LlmInvocationResultSchema.safeParse(existingInvocation.response);
      if (!parsedStored.success) {
        throw new GroundedAnswerValidationError(
          'SCHEMA_INVALID',
          'Stored grounded LLM invocation response failed schema validation.',
        );
      }

      if (
        parsedStored.data.provider !== llmConfig.provider ||
        existingInvocation.provider !== parsedStored.data.provider ||
        existingInvocation.model !== parsedStored.data.model ||
        existingInvocation.providerResponseId !== (parsedStored.data.interactionId ?? null)
      ) {
        throw new GroundedAnswerValidationError(
          'SOURCE_INTEGRITY_MISMATCH',
          'Completed durable LLM invocation metadata does not match stored response or workflow configuration.',
        );
      }

      const verifiedFromInvocation = verifyGroundedAnswer(parsedStored.data.text, ragCheckpoint);
      const expectedNodeOutput = GroundedLlmNodeOutputSchema.parse({
        ...parsedStored.data,
        text: verifiedFromInvocation.answer,
        grounded: verifiedFromInvocation,
      });
      if (
        serializeCanonicalJson(verifiedLlmOutput) !== serializeCanonicalJson(expectedNodeOutput)
      ) {
        throw new GroundedAnswerValidationError(
          'SOURCE_INTEGRITY_MISMATCH',
          'Recovered grounded LLM checkpoint does not match authoritative durable invocation output.',
        );
      }
      return;
    }

    if (params.nodePlan.type === 'OUTPUT') {
      const outputExecutor = this.executorRegistry.getExecutor('OUTPUT');
      const expectedOutput = await outputExecutor.execute(
        {
          executionId: params.executionId,
          workspaceId: params.workspaceId,
          workflowId: params.workflowId,
          workflowVersionId: params.workflowVersionId,
          workerId: this.workerId,
          nodeId: params.nodePlan.id,
          executionInput: params.executionInput,
          ...(params.signal ? { signal: params.signal } : {}),
        },
        params.nodePlan.config,
        {
          inputNodeId: params.plan.inputNode.id,
          completedOutputs: params.completedOutputs,
        },
      );
      if (
        serializeCanonicalJson(params.recoveredOutput) !== serializeCanonicalJson(expectedOutput)
      ) {
        throw new GroundedAnswerValidationError(
          'OUTPUT_INTEGRITY_MISMATCH',
          'Recovered OUTPUT checkpoint does not match authoritative upstream outputs.',
        );
      }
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
      this.logger.error('Failed to load pinned workflow version', {
        workflowVersionId: ref.workflowVersionId,
        workflowId: ref.workflowId,
        workspaceId: ref.workspaceId,
        code: 'RUNTIME_PERSISTENCE_FAILED',
      });
      throw new RuntimePersistenceError(
        'RUNTIME_PERSISTENCE_FAILED',
        'Failed to load pinned workflow version due to a persistence error.',
        { cause: error },
      );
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

  private async persistPendingPreflightRejection(
    runtime: { readonly workerId: string },
    executionId: string,
    preflightError: WorkflowRuntimeError,
  ): Promise<ExecuteWorkflowResult | null> {
    if (typeof this.lifecycleRepo.rejectPendingExecutionPreflight !== 'function') {
      return null;
    }

    const failureInput = toSanitizedExecutionFailureInput(preflightError);
    this.logger.error('Workflow execution rejected during preflight compatibility check', {
      executionId,
      code: failureInput.code,
      message: failureInput.message,
    });

    try {
      await this.lifecycleRepo.rejectPendingExecutionPreflight(runtime, {
        executionId,
        error: failureInput,
      });
      return null;
    } catch (secondaryError) {
      if (secondaryError instanceof ExecutionTransitionConflictError) {
        return {
          outcome: 'rejected_admission',
          reason: secondaryError.reason,
          executionId,
          currentStatus: secondaryError.currentStatus,
        };
      }
      if (secondaryError instanceof ResourceNotFoundError) {
        throw new WorkflowRuntimeError('RESOURCE_NOT_FOUND', secondaryError.message, {
          cause: secondaryError,
        });
      }
      // Preserve retry path for transient DB/infrastructure outages during failure persistence
      // without leaking raw database error messages into logs, BullMQ failedReason, or responses.
      this.logger.error('Failed to persist preflight rejection', {
        executionId,
        code: 'RUNTIME_PERSISTENCE_FAILED',
        preflightCode: failureInput.code,
      });
      throw new RuntimePersistenceError(
        'RUNTIME_PERSISTENCE_FAILED',
        `Preflight failure persistence failed for execution '${executionId}' after error (${failureInput.code}).`,
        { cause: preflightError, secondaryFailure: secondaryError },
      );
    }
  }
}

const DETERMINISTIC_PREFLIGHT_ERROR_CODES = new Set([
  'UNSUPPORTED_WORKFLOW_SHAPE',
  'INVALID_PUBLISHED_DEFINITION',
  'UNSUPPORTED_NODE_OPERATION',
  'MISSING_DATA_REFERENCE',
]);

function isDeterministicPreflightError(error: unknown): error is WorkflowRuntimeError {
  return (
    error instanceof WorkflowRuntimeError && DETERMINISTIC_PREFLIGHT_ERROR_CODES.has(error.code)
  );
}

function isLeaseConflictOrLost(error: unknown): boolean {
  return (
    error instanceof ExecutionLeaseLostError ||
    (error instanceof ExecutionTransitionConflictError && error.reason === 'LEASE_CONFLICT') ||
    (error instanceof NodeExecutionConflictError && error.reason === 'LEASE_CONFLICT') ||
    (error instanceof LlmInvocationConflictError && error.reason === 'LEASE_CONFLICT')
  );
}

function normalizePrimaryError(error: unknown): WorkflowRuntimeError {
  if (error instanceof WorkflowRuntimeError) {
    return error;
  }
  if (
    (error instanceof ExecutionTransitionConflictError && error.reason === 'LEASE_CONFLICT') ||
    (error instanceof NodeExecutionConflictError && error.reason === 'LEASE_CONFLICT') ||
    (error instanceof LlmInvocationConflictError && error.reason === 'LEASE_CONFLICT')
  ) {
    return new ExecutionLeaseLostError(error.message, { cause: error });
  }
  if (error instanceof LlmInvocationConflictError) {
    return new RuntimePersistenceError('NODE_STATE_CONFLICT', error.message, { cause: error });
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

/**
 * Resolves an LLM prompt binding strictly from literal text or upstream runtime values.
 * Never evaluates JavaScript or promotes upstream values into `systemInstruction`.
 */
export function resolveLlmPromptText(
  binding: LlmPromptBinding,
  resolvedInputs: ResolvedNodeInputs,
): string {
  if (binding.type === 'literal') {
    if (binding.value.trim().length === 0) {
      throw new InvalidNodeInputError('LLM prompt literal must not be empty or whitespace-only.');
    }
    return binding.value;
  }

  const traversal = resolveValueReference(binding.reference, resolvedInputs);
  if (!traversal.found || traversal.value === undefined) {
    const label =
      binding.reference.source === 'input'
        ? `input.${binding.reference.field}`
        : `node_output.${binding.reference.nodeId}`;
    throw new MissingDataReferenceError(`Missing required LLM prompt reference '${label}'.`);
  }

  if (traversal.value === null) {
    throw new InvalidNodeInputError('LLM prompt reference resolved to null.');
  }

  let text: string;
  if (typeof traversal.value === 'string') {
    text = traversal.value;
  } else if (typeof traversal.value === 'number' && Number.isFinite(traversal.value)) {
    text = String(traversal.value);
  } else if (typeof traversal.value === 'boolean') {
    text = String(traversal.value);
  } else {
    text = JSON.stringify(cloneAndBoundJsonValue(traversal.value, 'LLM prompt reference'));
  }

  if (text.trim().length === 0) {
    throw new InvalidNodeInputError('Resolved LLM prompt must not be empty or whitespace-only.');
  }

  return text;
}

/**
 * Produces a deterministic SHA-256 fingerprint for an LLM request without storing raw prompt text.
 */
export function computeLlmRequestFingerprint(input: {
  readonly provider: string;
  readonly model: string;
  readonly systemInstruction?: string | undefined;
  readonly prompt: string;
  readonly maxOutputTokens: number;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'llm_req_v1',
        input.provider,
        input.model,
        input.systemInstruction ?? null,
        input.prompt,
        input.maxOutputTokens,
      ]),
      'utf8',
    )
    .digest('hex');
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
