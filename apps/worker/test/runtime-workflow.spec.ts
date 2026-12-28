import { describe, expect, it, vi } from 'vitest';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  ExecutionStatus,
  ExecutionTransitionConflictError,
  NodeExecutionConflictError,
  ResourceNotFoundError,
  type ExecutionLifecycleRepository,
  type NodeExecutionRepository,
  type Prisma,
  type PrismaClient,
} from '@flowforge/database';
import {
  cloneAndBoundJsonValue,
  DeterministicWorkflowRunner,
  InputNodeExecutor,
  InvalidNodeInputError,
  InvalidPublishedWorkflowError,
  MissingDataReferenceError,
  NodeExecutorRegistry,
  OutputNodeExecutor,
  planPhase3ALinearWorkflow,
  RuntimePersistenceError,
  TransformExecutionError,
  TransformNodeExecutor,
  UnsupportedNodeOperationError,
  UnsupportedWorkflowShapeError,
  type NodeExecutionContext,
  type ResolvedNodeInputs,
} from '../src/runtime/index.js';
import { processExecutionQueueJob } from '../src/consumer/execution-job-processor.js';
import type { LlmProvider } from '../src/llm/llm-provider-types.js';
import { UnrecoverableError } from 'bullmq';

function createValidLinearWorkflowGraph(dividerRightIsRef = false): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: {
          fields: [
            { name: 'repo', type: 'string', required: true },
            { name: 'items', type: 'number', required: true },
            { name: 'divisor', type: 'number', required: false, defaultValue: 2 },
            { name: 'includeBadge', type: 'boolean', required: false, defaultValue: true },
            { name: 'meta', type: 'json', required: false },
          ],
        },
      },
      {
        id: 'tx-1',
        type: 'TRANSFORM',
        position: { x: 200, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'score',
              operator: 'divide',
              left: { type: 'reference', reference: { source: 'input', field: 'items', path: [] } },
              right: dividerRightIsRef
                ? { type: 'reference', reference: { source: 'input', field: 'divisor', path: [] } }
                : { type: 'literal', value: 2 },
            },
            {
              operation: 'template_string',
              targetKey: 'headline',
              segments: [
                { type: 'text', text: 'Repo ' },
                { type: 'reference', reference: { source: 'input', field: 'repo', path: [] } },
                { type: 'text', text: ' badge=' },
                {
                  type: 'reference',
                  reference: { source: 'input', field: 'includeBadge', path: [] },
                },
              ],
            },
            {
              operation: 'json_pick',
              targetKey: 'author',
              source: { source: 'input', field: 'meta', path: ['author', 'login'] },
              fallbackValue: 'anonymous',
            },
            {
              operation: 'json_set',
              targetKey: 'version',
              value: { type: 'literal', value: 1 },
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 400, y: 0 },
        config: {
          payloadMapping: {
            repo: { type: 'reference', reference: { source: 'input', field: 'repo', path: [] } },
            score: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-1', path: ['score'] },
            },
            headline: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-1', path: ['headline'] },
            },
            author: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-1', path: ['author'] },
            },
            mode: { type: 'literal', value: 'deterministic-v1' },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'tx-1' },
      { id: 'e2', source: 'tx-1', target: 'output-1' },
    ],
  };
}

function createNodeContext(
  executionInput: Prisma.JsonValue | null,
  nodeId = 'node-1',
): NodeExecutionContext {
  return {
    executionId: 'exec-unit-1',
    workspaceId: 'ws-unit-1',
    workflowId: 'wf-unit-1',
    workflowVersionId: 'ver-unit-1',
    workerId: 'unit-worker',
    nodeId,
    executionInput,
  };
}

describe('Phase 3A Deterministic Workflow Runtime (Offline Unit Tests)', () => {
  describe('Linear Graph Planner (planPhase3ALinearWorkflow)', () => {
    it('plans a valid INPUT -> TRANSFORM -> OUTPUT chain in exact topological order', () => {
      const plan = planPhase3ALinearWorkflow(createValidLinearWorkflowGraph());
      expect(plan.orderedNodes.map((n) => [n.id, n.type])).toEqual([
        ['input-1', 'INPUT'],
        ['tx-1', 'TRANSFORM'],
        ['output-1', 'OUTPUT'],
      ]);
    });

    it('rejects malformed definitions, missing references, cycles, extra nodes, branching, and unsupported node types', () => {
      expect(() => planPhase3ALinearWorkflow({ bad: true })).toThrow(InvalidPublishedWorkflowError);

      // 2-node INPUT -> OUTPUT rejected by linear shape guard
      const twoNode: WorkflowGraph = {
        nodes: [
          { id: 'in-1', type: 'INPUT', position: { x: 0, y: 0 }, config: { fields: [] } },
          {
            id: 'out-1',
            type: 'OUTPUT',
            position: { x: 100, y: 0 },
            config: { payloadMapping: { ok: { type: 'literal', value: true } } },
          },
        ],
        edges: [{ id: 'e1', source: 'in-1', target: 'out-1' }],
      };
      expect(() => planPhase3ALinearWorkflow(twoNode)).toThrow(UnsupportedWorkflowShapeError);

      // 4-node INPUT -> TRANSFORM -> TRANSFORM -> OUTPUT rejected by Phase 3A shape guard
      const fourNode: WorkflowGraph = {
        nodes: [
          { id: 'in-1', type: 'INPUT', position: { x: 0, y: 0 }, config: { fields: [] } },
          {
            id: 'tx-1',
            type: 'TRANSFORM',
            position: { x: 100, y: 0 },
            config: {
              rules: [
                { operation: 'json_set', targetKey: 'a', value: { type: 'literal', value: 1 } },
              ],
            },
          },
          {
            id: 'tx-2',
            type: 'TRANSFORM',
            position: { x: 200, y: 0 },
            config: {
              rules: [
                { operation: 'json_set', targetKey: 'b', value: { type: 'literal', value: 2 } },
              ],
            },
          },
          {
            id: 'out-1',
            type: 'OUTPUT',
            position: { x: 300, y: 0 },
            config: { payloadMapping: { ok: { type: 'literal', value: true } } },
          },
        ],
        edges: [
          { id: 'e1', source: 'in-1', target: 'tx-1' },
          { id: 'e2', source: 'tx-1', target: 'tx-2' },
          { id: 'e3', source: 'tx-2', target: 'out-1' },
        ],
      };
      expect(() => planPhase3ALinearWorkflow(fourNode)).toThrow(UnsupportedWorkflowShapeError);

      // Unsupported node kind (APPROVAL instead of TRANSFORM)
      const approvalGraph: WorkflowGraph = {
        nodes: [
          { id: 'in-1', type: 'INPUT', position: { x: 0, y: 0 }, config: { fields: [] } },
          {
            id: 'appr-1',
            type: 'APPROVAL',
            position: { x: 100, y: 0 },
            config: {
              title: 'Approve',
              policy: { roles: ['OWNER'] },
              timeoutMinutes: 60,
              timeoutAction: 'EXPIRE',
            },
          },
          {
            id: 'out-1',
            type: 'OUTPUT',
            position: { x: 200, y: 0 },
            config: { payloadMapping: { ok: { type: 'literal', value: true } } },
          },
        ],
        edges: [
          { id: 'e1', source: 'in-1', target: 'appr-1' },
          { id: 'e2', source: 'appr-1', target: 'out-1' },
        ],
      };
      expect(() => planPhase3ALinearWorkflow(approvalGraph)).toThrow(UnsupportedNodeOperationError);

      // Missing producer / undeclared input reference
      const badRefGraph: WorkflowGraph = {
        ...createValidLinearWorkflowGraph(),
        nodes: [
          createValidLinearWorkflowGraph().nodes[0]!,
          createValidLinearWorkflowGraph().nodes[1]!,
          {
            id: 'output-1',
            type: 'OUTPUT',
            position: { x: 400, y: 0 },
            config: {
              payloadMapping: {
                missing: {
                  type: 'reference',
                  reference: { source: 'input', field: 'unknown', path: [] },
                },
              },
            },
          },
        ],
      };
      expect(() => planPhase3ALinearWorkflow(badRefGraph)).toThrow(MissingDataReferenceError);
    });
  });

  describe('Deterministic Node Executors & Data Resolution', () => {
    it('executes INPUT validation, defaults, type checks, and zero-field pass-through', () => {
      const inputExec = new InputNodeExecutor();
      const plan = planPhase3ALinearWorkflow(createValidLinearWorkflowGraph());

      const validOut = inputExec.execute(
        createNodeContext({ repo: 'FlowForge', items: 10 }, 'input-1'),
        plan.inputNode.config,
        { inputNodeId: 'input-1', completedOutputs: new Map() },
      );
      expect(validOut).toEqual({
        repo: 'FlowForge',
        items: 10,
        divisor: 2,
        includeBadge: true,
      });

      // Missing required field or wrong type -> InvalidNodeInputError
      expect(() =>
        inputExec.execute(
          createNodeContext({ repo: 'FlowForge' }, 'input-1'),
          plan.inputNode.config,
          {
            inputNodeId: 'input-1',
            completedOutputs: new Map(),
          },
        ),
      ).toThrow(InvalidNodeInputError);

      expect(() =>
        inputExec.execute(
          createNodeContext({ repo: 'FlowForge', items: 'not-a-number' }, 'input-1'),
          plan.inputNode.config,
          { inputNodeId: 'input-1', completedOutputs: new Map() },
        ),
      ).toThrow(InvalidNodeInputError);

      expect(() =>
        inputExec.execute(createNodeContext(null, 'input-1'), plan.inputNode.config, {
          inputNodeId: 'input-1',
          completedOutputs: new Map(),
        }),
      ).toThrow(InvalidNodeInputError);

      // Empty fields preserves null / array / scalar
      for (const trigger of [null, [1, 2, 3], 'hello', 42, { nested: true }]) {
        expect(
          inputExec.execute(
            createNodeContext(trigger, 'input-1'),
            { fields: [] },
            { inputNodeId: 'input-1', completedOutputs: new Map() },
          ),
        ).toEqual(trigger);
      }
    });

    it('computes real deterministic TRANSFORM outputs across different inputs and rejects runtime arithmetic/reference failures', () => {
      const txExec = new TransformNodeExecutor();
      const outExec = new OutputNodeExecutor();
      const plan = planPhase3ALinearWorkflow(createValidLinearWorkflowGraph(true));

      const runWithInput = (inputVal: Record<string, Prisma.JsonValue>) => {
        const inputOut = new InputNodeExecutor().execute(
          createNodeContext(inputVal, 'input-1'),
          plan.inputNode.config,
          { inputNodeId: 'input-1', completedOutputs: new Map() },
        );
        const outputs = new Map<string, Prisma.JsonValue | null>([['input-1', inputOut]]);
        const resolved: ResolvedNodeInputs = { inputNodeId: 'input-1', completedOutputs: outputs };
        expect(plan.transformNode).toBeDefined();
        const txOut = txExec.execute(
          createNodeContext(inputVal, 'tx-1'),
          plan.transformNode!.config,
          resolved,
        );
        outputs.set('tx-1', txOut);
        return outExec.execute(
          createNodeContext(inputVal, 'output-1'),
          plan.outputNode.config,
          resolved,
        );
      };

      const res1 = runWithInput({
        repo: 'alpha',
        items: 10,
        divisor: 2,
        includeBadge: true,
        meta: { author: { login: 'alice' } },
      });
      const res2 = runWithInput({
        repo: 'beta',
        items: 15,
        divisor: 3,
        includeBadge: false,
      });

      expect(res1).toEqual({
        repo: 'alpha',
        score: 5,
        headline: 'Repo alpha badge=true',
        author: 'alice',
        mode: 'deterministic-v1',
      });
      expect(res2).toEqual({
        repo: 'beta',
        score: 5,
        headline: 'Repo beta badge=false',
        author: 'anonymous',
        mode: 'deterministic-v1',
      });
      expect(res1).not.toEqual(res2);

      // Division by zero at runtime -> TransformExecutionError
      expect(() => runWithInput({ repo: 'zero', items: 10, divisor: 0 })).toThrow(
        TransformExecutionError,
      );

      // Uncompleted upstream node output -> MissingDataReferenceError
      expect(() =>
        outExec.execute(createNodeContext({}, 'output-1'), plan.outputNode.config, {
          inputNodeId: 'input-1',
          completedOutputs: new Map(),
        }),
      ).toThrow(MissingDataReferenceError);

      // All math operators & negative zero normalization
      const mathOut = txExec.execute(
        createNodeContext({}, 'tx-math'),
        {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'added',
              operator: 'add',
              left: { type: 'literal', value: 7 },
              right: { type: 'literal', value: 3 },
            },
            {
              operation: 'math_op',
              targetKey: 'sub',
              operator: 'subtract',
              left: { type: 'literal', value: 7 },
              right: { type: 'literal', value: 3 },
            },
            {
              operation: 'math_op',
              targetKey: 'mul',
              operator: 'multiply',
              left: { type: 'literal', value: -0 },
              right: { type: 'literal', value: 5 },
            },
          ],
        },
        { inputNodeId: 'input-1', completedOutputs: new Map() },
      );
      expect(mathOut).toEqual({ added: 10, sub: 4, mul: 0 });
      expect(Object.is((mathOut as Record<string, number>).mul, -0)).toBe(false);
    });

    it('rejects unsupported node types, invalid JSON values, and oversized outputs', () => {
      const registry = new NodeExecutorRegistry();
      expect(() => registry.getExecutor('LLM')).toThrow(UnsupportedNodeOperationError);

      const circular: Record<string, unknown> = {};
      circular.self = circular;
      expect(() => cloneAndBoundJsonValue(circular, 'test')).toThrow(InvalidNodeInputError);
      expect(() => cloneAndBoundJsonValue(Number.NaN, 'test')).toThrow(InvalidNodeInputError);
      expect(() => cloneAndBoundJsonValue({ huge: 'x'.repeat(270_000) }, 'test')).toThrow(
        InvalidNodeInputError,
      );
    });
  });

  describe('DeterministicWorkflowRunner Admission & Error Boundaries (Mocked Repos)', () => {
    it('rejects unsupported workflow shapes in preflight BEFORE starting Execution', async () => {
      const base = createValidLinearWorkflowGraph();
      const fourNodeGraph: WorkflowGraph = {
        nodes: [
          base.nodes[0]!,
          base.nodes[1]!,
          {
            id: 'tx-extra',
            type: 'TRANSFORM',
            position: { x: 300, y: 0 },
            config: {
              rules: [
                { operation: 'json_set', targetKey: 'k', value: { type: 'literal', value: 1 } },
              ],
            },
          },
          base.nodes[2]!,
        ],
        edges: [
          { id: 'e1', source: 'input-1', target: 'tx-1' },
          { id: 'e2', source: 'tx-1', target: 'tx-extra' },
          { id: 'e3', source: 'tx-extra', target: 'output-1' },
        ],
      };

      const prismaMock = {
        workflowVersion: {
          findFirst: vi.fn().mockResolvedValue({ id: 'ver-4', definition: fourNodeGraph }),
        },
      } as unknown as PrismaClient;

      const lifecycleMock = {
        getExecutionLifecycleState: vi.fn().mockResolvedValue({
          id: 'exec-preflight',
          workspaceId: 'ws-1',
          workflowId: 'wf-1',
          workflowVersionId: 'ver-4',
          status: ExecutionStatus.PENDING,
          triggerType: 'MANUAL',
          startedAt: null,
          completedAt: null,
          createdAt: new Date(),
          input: {},
          output: null,
          error: null,
        }),
        startExecution: vi.fn(),
        failExecution: vi.fn(),
      } as unknown as ExecutionLifecycleRepository;
      const nodeMock = { startNodeAttempt: vi.fn() } as unknown as NodeExecutionRepository;

      const runner = new DeterministicWorkflowRunner({
        prisma: prismaMock,
        workerId: 'mock-worker',
        lifecycleRepo: lifecycleMock,
        nodeRepo: nodeMock,
      });

      await expect(runner.runExecution('exec-preflight')).rejects.toThrow(
        UnsupportedWorkflowShapeError,
      );
      expect(lifecycleMock.startExecution).not.toHaveBeenCalled();
      expect(lifecycleMock.failExecution).not.toHaveBeenCalled();
      expect(nodeMock.startNodeAttempt).not.toHaveBeenCalled();
    });

    it('returns rejected_admission immediately when startExecution conflicts without touching nodes', async () => {
      const prismaMock = { workflowVersion: { findFirst: vi.fn() } } as unknown as PrismaClient;
      const lifecycleMock = {
        startExecution: vi
          .fn()
          .mockRejectedValue(
            new ExecutionTransitionConflictError(
              'ALREADY_RUNNING',
              ExecutionStatus.RUNNING,
              ExecutionStatus.RUNNING,
              'Already running',
            ),
          ),
      } as unknown as ExecutionLifecycleRepository;
      const nodeMock = { startNodeAttempt: vi.fn() } as unknown as NodeExecutionRepository;

      const runner = new DeterministicWorkflowRunner({
        prisma: prismaMock,
        workerId: 'mock-worker',
        lifecycleRepo: lifecycleMock,
        nodeRepo: nodeMock,
      });

      const res = await runner.runExecution('exec-1');
      expect(res).toEqual({
        outcome: 'rejected_admission',
        reason: 'ALREADY_RUNNING',
        executionId: 'exec-1',
        currentStatus: ExecutionStatus.RUNNING,
      });
      expect(prismaMock.workflowVersion.findFirst).not.toHaveBeenCalled();
      expect(nodeMock.startNodeAttempt).not.toHaveBeenCalled();
    });

    it('propagates secondary persistence errors transparently if failNodeAttempt throws', async () => {
      const graph = createValidLinearWorkflowGraph();
      const prismaMock = {
        workflowVersion: {
          findFirst: vi.fn().mockResolvedValue({ id: 'ver-1', definition: graph }),
        },
      } as unknown as PrismaClient;
      const lifecycleMock = {
        startExecution: vi.fn().mockResolvedValue({
          execution: {
            id: 'exec-1',
            workspaceId: 'ws-1',
            workflowId: 'wf-1',
            workflowVersionId: 'ver-1',
            status: ExecutionStatus.RUNNING,
            triggerType: 'MANUAL',
            startedAt: new Date(),
            completedAt: null,
            createdAt: new Date(),
            input: { wrong: true }, // triggers InvalidNodeInputError
            output: null,
            error: null,
          },
          event: {
            id: 'ev-1',
            executionId: 'exec-1',
            type: 'EXECUTION_STARTED',
            sequence: 1,
            payload: {},
            createdAt: new Date(),
          },
          leaseToken: '11111111-1111-4111-8111-111111111111',
        }),
        failExecution: vi.fn(),
        getExecutionLifecycleState: vi.fn().mockResolvedValue({
          id: 'exec-1',
          workspaceId: 'ws-1',
          workflowId: 'wf-1',
          workflowVersionId: 'ver-1',
          status: ExecutionStatus.PENDING,
          triggerType: 'MANUAL',
          startedAt: null,
          completedAt: null,
          createdAt: new Date(),
          input: { wrong: true },
          output: null,
          error: null,
        }),
      } as unknown as ExecutionLifecycleRepository;
      const nodeMock = {
        startNodeAttempt: vi.fn().mockResolvedValue({
          nodeExecution: { id: 'ne-1', attempt: 1 },
          event: {
            id: 'ev-2',
            executionId: 'exec-1',
            type: 'NODE_ATTEMPT_STARTED',
            sequence: 2,
            payload: {},
            createdAt: new Date(),
          },
        }),
        failNodeAttempt: vi
          .fn()
          .mockRejectedValue(new NodeExecutionConflictError('STALE_ATTEMPT', 'secondary conflict')),
      } as unknown as NodeExecutionRepository;

      const runner = new DeterministicWorkflowRunner({
        prisma: prismaMock,
        workerId: 'mock-worker',
        lifecycleRepo: lifecycleMock,
        nodeRepo: nodeMock,
      });

      const err = await runner.runExecution('exec-1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RuntimePersistenceError);
      expect((err as RuntimePersistenceError).code).toBe('RUNTIME_PERSISTENCE_FAILED');
      expect((err as RuntimePersistenceError).secondaryFailure).toBeInstanceOf(
        NodeExecutionConflictError,
      );
      expect(lifecycleMock.failExecution).not.toHaveBeenCalled();
    });

    it('maps missing execution to RESOURCE_NOT_FOUND cleanly', async () => {
      const prismaMock = {} as unknown as PrismaClient;
      const lifecycleMock = {
        startExecution: vi
          .fn()
          .mockRejectedValue(new ResourceNotFoundError('Execution was not found.')),
      } as unknown as ExecutionLifecycleRepository;

      const runner = new DeterministicWorkflowRunner({
        prisma: prismaMock,
        workerId: 'mock-worker',
        lifecycleRepo: lifecycleMock,
      });

      await expect(runner.runExecution('missing-exec')).rejects.toMatchObject({
        code: 'RESOURCE_NOT_FOUND',
      });
    });

    it('rejects a PENDING execution deterministically when scoped pinned-version lookup returns null', async () => {
      const findFirst = vi.fn().mockResolvedValue(null);
      const prismaMock = {
        workflowVersion: { findFirst },
      } as unknown as PrismaClient;

      const rejectPendingExecutionPreflight = vi.fn().mockResolvedValue({
        execution: { id: 'exec-missing-ver', status: ExecutionStatus.FAILED },
        event: { id: 'ev-fail-1', type: 'EXECUTION_FAILED' },
      });
      const lifecycleMock = {
        getExecutionLifecycleState: vi.fn().mockResolvedValue({
          id: 'exec-missing-ver',
          workspaceId: 'ws-tenant-a',
          workflowId: 'wf-1',
          workflowVersionId: 'ver-missing',
          status: ExecutionStatus.PENDING,
          triggerType: 'MANUAL',
          startedAt: null,
          completedAt: null,
          createdAt: new Date(),
          input: {},
          output: null,
          error: null,
        }),
        rejectPendingExecutionPreflight,
        startExecution: vi.fn(),
        failExecution: vi.fn(),
      } as unknown as ExecutionLifecycleRepository;
      const nodeMock = { startNodeAttempt: vi.fn() } as unknown as NodeExecutionRepository;
      const llmSpy = {
        provider: 'gemini' as const,
        model: 'mock-gemini',
        generateText: vi.fn(),
      } as unknown as LlmProvider;

      const runner = new DeterministicWorkflowRunner({
        prisma: prismaMock,
        workerId: 'mock-worker',
        lifecycleRepo: lifecycleMock,
        nodeRepo: nodeMock,
        llmProvider: llmSpy,
      });

      await expect(runner.runExecution('exec-missing-ver')).rejects.toThrow(
        InvalidPublishedWorkflowError,
      );
      expect(findFirst).toHaveBeenCalledWith({
        where: {
          id: 'ver-missing',
          workflowId: 'wf-1',
          workflow: { workspaceId: 'ws-tenant-a' },
        },
        select: { id: true, definition: true },
      });
      expect(rejectPendingExecutionPreflight).toHaveBeenCalledTimes(1);
      expect(rejectPendingExecutionPreflight).toHaveBeenCalledWith(
        { workerId: 'mock-worker' },
        {
          executionId: 'exec-missing-ver',
          error: expect.objectContaining({
            code: 'INVALID_PUBLISHED_DEFINITION',
            retryable: false,
          }),
        },
      );
      expect(lifecycleMock.startExecution).not.toHaveBeenCalled();
      expect(lifecycleMock.failExecution).not.toHaveBeenCalled();
      expect(nodeMock.startNodeAttempt).not.toHaveBeenCalled();
      expect(llmSpy.generateText).not.toHaveBeenCalled();
    });

    it('keeps transient pinned-version lookup errors retryable and strips synthetic sensitive DB details', async () => {
      const syntheticSecret = 'SYNTHETIC_FAKE_TOKEN_84729';
      const syntheticError = new Error(
        `connection failed for postgresql://fake_user:${syntheticSecret}@internal-db.example:5432/app`,
      );
      const prismaMock = {
        workflowVersion: {
          findFirst: vi.fn().mockRejectedValue(syntheticError),
        },
      } as unknown as PrismaClient;

      const rejectPendingExecutionPreflight = vi.fn();
      const lifecycleMock = {
        getExecutionLifecycleState: vi.fn().mockResolvedValue({
          id: 'exec-lookup-err',
          workspaceId: 'ws-1',
          workflowId: 'wf-1',
          workflowVersionId: 'ver-1',
          status: ExecutionStatus.PENDING,
          triggerType: 'MANUAL',
          startedAt: null,
          completedAt: null,
          createdAt: new Date(),
          input: {},
          output: null,
          error: null,
        }),
        rejectPendingExecutionPreflight,
        startExecution: vi.fn(),
      } as unknown as ExecutionLifecycleRepository;

      const logs: { level: string; message: string; context?: Record<string, unknown> }[] = [];
      const runner = new DeterministicWorkflowRunner({
        prisma: prismaMock,
        workerId: 'mock-worker',
        lifecycleRepo: lifecycleMock,
        logger: {
          info: (message, context) =>
            logs.push({ level: 'info', message, ...(context ? { context } : {}) }),
          error: (message, context) =>
            logs.push({ level: 'error', message, ...(context ? { context } : {}) }),
        },
      });

      const caught = await processExecutionQueueJob(
        { schemaVersion: 1, outboxEventId: 'evt-lookup-err', executionId: 'exec-lookup-err' },
        {
          runner,
          executionLeaseDurationMs: 20_000,
          logger: {
            info: (message, context) =>
              logs.push({ level: 'info', message, ...(context ? { context } : {}) }),
            error: (message, context) =>
              logs.push({ level: 'error', message, ...(context ? { context } : {}) }),
          },
        },
      ).catch((e: unknown) => e);

      expect(caught).toBeInstanceOf(RuntimePersistenceError);
      expect(caught).not.toBeInstanceOf(UnrecoverableError);
      expect((caught as RuntimePersistenceError).code).toBe('RUNTIME_PERSISTENCE_FAILED');
      expect((caught as RuntimePersistenceError).cause).toBe(syntheticError);
      expect((caught as RuntimePersistenceError).message).not.toContain(syntheticSecret);
      expect((caught as RuntimePersistenceError).message).not.toContain('internal-db.example');
      expect(JSON.stringify(logs)).not.toContain(syntheticSecret);
      expect(JSON.stringify(logs)).not.toContain('fake_user');
      expect(rejectPendingExecutionPreflight).not.toHaveBeenCalled();
      expect(lifecycleMock.startExecution).not.toHaveBeenCalled();
    });

    it('sanitizes transient preflight failure persistence errors across runner errors and worker logs', async () => {
      const unsupportedGraph: WorkflowGraph = {
        nodes: [
          { id: 'input-1', type: 'INPUT', position: { x: 0, y: 0 }, config: { fields: [] } },
          {
            id: 'output-1',
            type: 'OUTPUT',
            position: { x: 200, y: 0 },
            config: { payloadMapping: { ok: { type: 'literal', value: true } } },
          },
        ],
        edges: [{ id: 'e1', source: 'input-1', target: 'output-1' }],
      };
      const syntheticSecret = 'SYNTHETIC_DB_PASS_55190';
      const syntheticDbErr = new Error(
        `FATAL: password auth failed for synthetic_role:${syntheticSecret}@db-private.local:5432`,
      );
      const prismaMock = {
        workflowVersion: {
          findFirst: vi
            .fn()
            .mockResolvedValue({ id: 'ver-unsupported', definition: unsupportedGraph }),
        },
      } as unknown as PrismaClient;
      const lifecycleMock = {
        getExecutionLifecycleState: vi.fn().mockResolvedValue({
          id: 'exec-preflight-sanitize',
          workspaceId: 'ws-1',
          workflowId: 'wf-1',
          workflowVersionId: 'ver-unsupported',
          status: ExecutionStatus.PENDING,
          triggerType: 'MANUAL',
          startedAt: null,
          completedAt: null,
          createdAt: new Date(),
          input: {},
          output: null,
          error: null,
        }),
        rejectPendingExecutionPreflight: vi.fn().mockRejectedValue(syntheticDbErr),
        startExecution: vi.fn(),
      } as unknown as ExecutionLifecycleRepository;

      const logs: { level: string; message: string; context?: Record<string, unknown> }[] = [];
      const logger = {
        info: (message: string, context?: Record<string, unknown>) =>
          logs.push({ level: 'info', message, ...(context ? { context } : {}) }),
        error: (message: string, context?: Record<string, unknown>) =>
          logs.push({ level: 'error', message, ...(context ? { context } : {}) }),
      };

      const runner = new DeterministicWorkflowRunner({
        prisma: prismaMock,
        workerId: 'mock-worker',
        lifecycleRepo: lifecycleMock,
        logger,
      });

      const caught = await processExecutionQueueJob(
        {
          schemaVersion: 1,
          outboxEventId: 'evt-preflight-sanitize',
          executionId: 'exec-preflight-sanitize',
        },
        { runner, executionLeaseDurationMs: 20_000, logger },
      ).catch((e: unknown) => e);

      expect(caught).toBeInstanceOf(RuntimePersistenceError);
      expect(caught).not.toBeInstanceOf(UnrecoverableError);
      const runtimeErr = caught as RuntimePersistenceError;
      expect(runtimeErr.code).toBe('RUNTIME_PERSISTENCE_FAILED');
      expect(runtimeErr.message).toContain('exec-preflight-sanitize');
      expect(runtimeErr.message).toContain('UNSUPPORTED_WORKFLOW_SHAPE');
      expect(runtimeErr.message).not.toContain(syntheticSecret);
      expect(runtimeErr.message).not.toContain('synthetic_role');
      expect(runtimeErr.message).not.toContain('db-private.local');
      expect(runtimeErr.secondaryFailure).toBe(syntheticDbErr);
      expect(runtimeErr.cause).toBeInstanceOf(UnsupportedWorkflowShapeError);
      expect(JSON.stringify(logs)).not.toContain(syntheticSecret);
      expect(JSON.stringify(logs)).not.toContain('synthetic_role');
      expect(JSON.stringify(logs)).not.toContain('db-private.local');
    });

    it('handles concurrent preflight rejection races and duplicate delivery after terminal rejection', async () => {
      const unsupportedGraph: WorkflowGraph = {
        nodes: [
          { id: 'input-1', type: 'INPUT', position: { x: 0, y: 0 }, config: { fields: [] } },
          {
            id: 'output-1',
            type: 'OUTPUT',
            position: { x: 200, y: 0 },
            config: { payloadMapping: { ok: { type: 'literal', value: true } } },
          },
        ],
        edges: [{ id: 'e1', source: 'input-1', target: 'output-1' }],
      };
      const findFirst = vi
        .fn()
        .mockResolvedValue({ id: 'ver-unsupported', definition: unsupportedGraph });
      const prismaMock = {
        workflowVersion: { findFirst },
      } as unknown as PrismaClient;

      let status: ExecutionStatus = ExecutionStatus.PENDING;
      const getExecutionLifecycleState = vi.fn().mockImplementation(async () => ({
        id: 'exec-race-unit',
        workspaceId: 'ws-1',
        workflowId: 'wf-1',
        workflowVersionId: 'ver-unsupported',
        status,
        triggerType: 'MANUAL',
        startedAt: null,
        completedAt: status === ExecutionStatus.FAILED ? new Date() : null,
        createdAt: new Date(),
        input: {},
        output: null,
        error: null,
      }));
      const rejectPendingExecutionPreflight = vi.fn().mockImplementation(async () => {
        if (status !== ExecutionStatus.PENDING) {
          throw new ExecutionTransitionConflictError(
            'ALREADY_TERMINAL',
            status,
            ExecutionStatus.FAILED,
            'Already rejected.',
          );
        }
        status = ExecutionStatus.FAILED;
        return {
          execution: { id: 'exec-race-unit', status: ExecutionStatus.FAILED },
          event: { id: 'ev-1', type: 'EXECUTION_FAILED' },
        };
      });
      const lifecycleMock = {
        getExecutionLifecycleState,
        rejectPendingExecutionPreflight,
        startExecution: vi.fn(),
      } as unknown as ExecutionLifecycleRepository;
      const nodeMock = { startNodeAttempt: vi.fn() } as unknown as NodeExecutionRepository;

      const runnerA = new DeterministicWorkflowRunner({
        prisma: prismaMock,
        workerId: 'worker-a',
        lifecycleRepo: lifecycleMock,
        nodeRepo: nodeMock,
      });
      const runnerB = new DeterministicWorkflowRunner({
        prisma: prismaMock,
        workerId: 'worker-b',
        lifecycleRepo: lifecycleMock,
        nodeRepo: nodeMock,
      });

      const raceSettled = await Promise.allSettled([
        runnerA.runExecution('exec-race-unit'),
        runnerB.runExecution('exec-race-unit'),
      ]);
      const rejected = raceSettled.filter((s) => s.status === 'rejected');
      const skipped = raceSettled.filter(
        (s) => s.status === 'fulfilled' && s.value.outcome === 'rejected_admission',
      );
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        UnsupportedWorkflowShapeError,
      );
      expect(skipped).toHaveLength(1);
      expect((skipped[0] as PromiseFulfilledResult<unknown>).value).toMatchObject({
        outcome: 'rejected_admission',
        reason: 'ALREADY_TERMINAL',
        executionId: 'exec-race-unit',
        currentStatus: ExecutionStatus.FAILED,
      });
      expect(rejectPendingExecutionPreflight).toHaveBeenCalledTimes(2);

      // Duplicate delivery after terminal FAILED skips before version lookup or rejection
      findFirst.mockClear();
      rejectPendingExecutionPreflight.mockClear();
      const dup = await runnerA.runExecution('exec-race-unit');
      expect(dup).toEqual({
        outcome: 'rejected_admission',
        reason: 'ALREADY_TERMINAL',
        executionId: 'exec-race-unit',
        currentStatus: ExecutionStatus.FAILED,
      });
      expect(findFirst).not.toHaveBeenCalled();
      expect(rejectPendingExecutionPreflight).not.toHaveBeenCalled();
      expect(nodeMock.startNodeAttempt).not.toHaveBeenCalled();
    });

    it('rejects a publishable INPUT -> RAG -> LLM -> OUTPUT workflow during linear preflight planning', () => {
      const ragGraph: WorkflowGraph = {
        nodes: [
          {
            id: 'input-1',
            type: 'INPUT',
            position: { x: 0, y: 0 },
            config: { fields: [{ name: 'question', type: 'string', required: true }] },
          },
          {
            id: 'rag-1',
            type: 'RAG',
            position: { x: 200, y: 0 },
            config: {
              query: {
                type: 'reference',
                reference: { source: 'input', field: 'question', path: [] },
              },
            },
          },
          {
            id: 'llm-1',
            type: 'LLM',
            position: { x: 400, y: 0 },
            config: {
              provider: 'gemini',
              prompt: {
                type: 'reference',
                reference: { source: 'node_output', nodeId: 'rag-1', path: ['context'] },
              },
            },
          },
          {
            id: 'output-1',
            type: 'OUTPUT',
            position: { x: 600, y: 0 },
            config: {
              payloadMapping: {
                answer: {
                  type: 'reference',
                  reference: { source: 'node_output', nodeId: 'llm-1', path: ['text'] },
                },
              },
            },
          },
        ],
        edges: [
          { id: 'e1', source: 'input-1', target: 'rag-1' },
          { id: 'e2', source: 'rag-1', target: 'llm-1' },
          { id: 'e3', source: 'llm-1', target: 'output-1' },
        ],
      };

      expect(() => planPhase3ALinearWorkflow(ragGraph)).toThrow(UnsupportedWorkflowShapeError);
    });
  });
});
