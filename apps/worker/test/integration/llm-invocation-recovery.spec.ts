import { randomUUID } from 'node:crypto';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  createPrismaClient,
  ExecutionLifecycleRepository,
  ExecutionRepository,
  ExecutionStatus,
  getTestDatabaseUrl,
  LlmInvocationConflictError,
  LlmInvocationRepository,
  LlmInvocationStatus,
  NodeExecutionRepository,
  NodeExecutionStatus,
  WorkflowPublicationRepository,
  WorkflowRepository,
  WorkspaceRepository,
  type PrismaClient,
} from '@flowforge/database';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LlmProviderError, type LlmProvider } from '../../src/llm/index.js';
import {
  computeLlmRequestFingerprint,
  DeterministicWorkflowRunner,
  ExecutionLeaseLostError,
  LlmOutcomeUnknownError,
} from '../../src/runtime/index.js';

function buildInputLlmOutputGraph(systemInstruction?: string): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [{ name: 'prompt', type: 'string', required: true }] },
      },
      {
        id: 'llm-1',
        type: 'LLM',
        position: { x: 240, y: 0 },
        config: {
          provider: 'gemini',
          prompt: {
            type: 'reference',
            reference: { source: 'input', field: 'prompt', path: [] },
          },
          ...(systemInstruction !== undefined ? { systemInstruction } : {}),
          maxTokens: 128,
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 480, y: 0 },
        config: {
          payloadMapping: {
            answer: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'llm-1', path: ['text'] },
            },
            llm: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'llm-1', path: [] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'llm-1' },
      { id: 'e2', source: 'llm-1', target: 'output-1' },
    ],
  };
}

describe('Phase 3D-B LLM Invocation Ledger & Recovery (Live PostgreSQL 17)', () => {
  let prisma: PrismaClient;
  let workspaceRepo: WorkspaceRepository;
  let workflowRepo: WorkflowRepository;
  let pubRepo: WorkflowPublicationRepository;
  let execRepo: ExecutionRepository;
  let lifecycleRepo: ExecutionLifecycleRepository;
  let nodeRepo: NodeExecutionRepository;
  let invocationRepo: LlmInvocationRepository;

  const createdUserIds: string[] = [];
  const createdWorkspaceIds: string[] = [];

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: getTestDatabaseUrl() });
    workspaceRepo = new WorkspaceRepository(prisma);
    workflowRepo = new WorkflowRepository(prisma);
    pubRepo = new WorkflowPublicationRepository(prisma);
    execRepo = new ExecutionRepository(prisma);
    lifecycleRepo = new ExecutionLifecycleRepository(prisma);
    nodeRepo = new NodeExecutionRepository(prisma);
    invocationRepo = new LlmInvocationRepository(prisma);
  });

  afterAll(async () => {
    for (const wsId of createdWorkspaceIds) {
      const execRows = await prisma.execution.findMany({
        where: { workspaceId: wsId },
        select: { id: true },
      });
      if (execRows.length > 0) {
        await prisma.outboxEvent.deleteMany({
          where: { aggregateId: { in: execRows.map((e) => e.id) } },
        });
      }
      await prisma.execution.deleteMany({ where: { workspaceId: wsId } });
      await prisma.workflowVersion.deleteMany({ where: { workflow: { workspaceId: wsId } } });
      await prisma.workflow.deleteMany({ where: { workspaceId: wsId } });
      await prisma.workspace.deleteMany({ where: { id: wsId } });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await prisma.$disconnect();
  });

  async function createLlmExecutionFixture(graph: WorkflowGraph, promptText: string) {
    const suffix = randomUUID().slice(0, 8);
    const user = await prisma.user.create({
      data: { email: `llm-int-${suffix}@flowforge.local`, name: `LLM User ${suffix}` },
    });
    createdUserIds.push(user.id);

    const ws = await workspaceRepo.createWorkspace(
      { actorUserId: user.id },
      { name: `LLM WS ${suffix}`, slug: `llm-ws-${suffix}` },
    );
    createdWorkspaceIds.push(ws.id);

    const wf = await workflowRepo.createWorkflowDraft(
      { actorUserId: user.id, workspaceId: ws.id },
      { name: `LLM WF ${suffix}`, draftGraph: graph },
    );
    const pub = await pubRepo.publishWorkflow({ actorUserId: user.id, workspaceId: ws.id }, wf.id);
    const created = await execRepo.createExecutionRequest(
      { actorUserId: user.id, workspaceId: ws.id },
      {
        workflowId: wf.id,
        workflowVersionId: pub.workflowVersionId,
        idempotencyKey: `llm-${suffix}`,
        input: { prompt: promptText },
      },
    );

    return { user, ws, wf, pub, executionId: created.execution.id };
  }

  it('persists REQUEST_STARTED -> RESPONSE_STORED -> COMPLETED, passes separate systemInstruction, skips duplicates, and lets a new execution call intentionally', async () => {
    const fx = await createLlmExecutionFixture(
      buildInputLlmOutputGraph('Respond strictly as plain text.'),
      'Sensitive prompt text should not be duplicated into invocation table.',
    );

    let currentCheckExecutionId = fx.executionId;
    const generateText = vi.fn().mockImplementation(async (req) => {
      // Confirm REQUEST_STARTED is already durable in PostgreSQL BEFORE provider call returns.
      const rowDuringCall = await invocationRepo.getInvocationForNode(
        currentCheckExecutionId,
        'llm-1',
      );
      expect(rowDuringCall?.status).toBe(LlmInvocationStatus.REQUEST_STARTED);
      expect(rowDuringCall?.provider).toBe('gemini');
      expect(rowDuringCall?.model).toBe('gemini-2.5-flash');
      expect(JSON.stringify(rowDuringCall)).not.toContain(
        'Sensitive prompt text should not be duplicated',
      );
      expect(req.systemInstruction).toBe('Respond strictly as plain text.');
      expect(req.prompt).toBe(
        currentCheckExecutionId === fx.executionId
          ? 'Sensitive prompt text should not be duplicated into invocation table.'
          : 'Second intentional call',
      );

      return {
        text: 'Normalized Gemini answer.',
        provider: 'gemini' as const,
        model: 'gemini-2.5-flash',
        interactionId: 'int_live_test_1',
        status: 'completed',
        usage: { inputTokens: 15, outputTokens: 4, totalTokens: 19 },
      };
    });

    const provider: LlmProvider = {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      generateText,
    };

    const runner = new DeterministicWorkflowRunner({
      prisma,
      workerId: 'llm-worker-1',
      lifecycleRepo,
      nodeRepo,
      llmInvocationRepo: invocationRepo,
      llmProvider: provider,
    });

    const res = await runner.runExecution(fx.executionId);
    expect(res.outcome).toBe('completed');
    expect(generateText).toHaveBeenCalledTimes(1);
    if (res.outcome === 'completed') {
      expect(res.output).toMatchObject({
        answer: 'Normalized Gemini answer.',
        llm: {
          text: 'Normalized Gemini answer.',
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          usage: { inputTokens: 15, outputTokens: 4, totalTokens: 19 },
        },
      });
    }

    const finalInv = await invocationRepo.getInvocationForNode(fx.executionId, 'llm-1');
    expect(finalInv?.status).toBe(LlmInvocationStatus.COMPLETED);
    expect(finalInv?.providerResponseId).toBe('int_live_test_1');

    // Duplicate delivery / re-invocation must NOT call provider again or alter COMPLETED execution.
    const dup = await runner.runExecution(fx.executionId);
    expect(dup.outcome).toBe('rejected_admission');
    expect(generateText).toHaveBeenCalledTimes(1);

    // Separate intentional execution gets its own invocation record.
    const exec2 = await execRepo.createExecutionRequest(
      { actorUserId: fx.user.id, workspaceId: fx.ws.id },
      {
        workflowId: fx.wf.id,
        workflowVersionId: fx.pub.workflowVersionId,
        idempotencyKey: `llm-second-${randomUUID().slice(0, 8)}`,
        input: { prompt: 'Second intentional call' },
      },
    );
    currentCheckExecutionId = exec2.execution.id;
    const res2 = await runner.runExecution(exec2.execution.id);
    expect(res2.outcome).toBe('completed');
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it('reuses RESPONSE_STORED after lease recovery without calling Gemini again', async () => {
    const fx = await createLlmExecutionFixture(
      buildInputLlmOutputGraph(),
      'Recover stored response',
    );
    const workerA = { workerId: 'llm-crash-worker-a' };
    const started = await lifecycleRepo.startExecution(workerA, {
      executionId: fx.executionId,
      leaseDurationMs: 1_000,
    });
    const inputNode = await nodeRepo.startNodeAttempt(workerA, {
      executionId: fx.executionId,
      expectedExecutionLeaseToken: started.leaseToken!,
      nodeId: 'input-1',
    });
    await nodeRepo.completeNodeAttempt(workerA, {
      executionId: fx.executionId,
      expectedExecutionLeaseToken: started.leaseToken!,
      nodeId: 'input-1',
      expectedAttempt: inputNode.nodeExecution.attempt,
      output: { prompt: 'Recover stored response' },
    });
    const llmNode = await nodeRepo.startNodeAttempt(workerA, {
      executionId: fx.executionId,
      expectedExecutionLeaseToken: started.leaseToken!,
      nodeId: 'llm-1',
    });
    const fp = computeLlmRequestFingerprint({
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      prompt: 'Recover stored response',
      maxOutputTokens: 128,
    });
    await invocationRepo.beginInvocation(workerA, {
      executionId: fx.executionId,
      expectedExecutionLeaseToken: started.leaseToken!,
      nodeExecutionId: llmNode.nodeExecution.id,
      nodeId: 'llm-1',
      nodeAttempt: llmNode.nodeExecution.attempt,
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      requestFingerprint: fp,
    });
    await invocationRepo.recordInvocationResponse(workerA, {
      executionId: fx.executionId,
      expectedExecutionLeaseToken: started.leaseToken!,
      nodeId: 'llm-1',
      providerResponseId: 'int_recovered_1',
      response: {
        text: 'Already persisted response.',
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        interactionId: 'int_recovered_1',
        status: 'completed',
      },
    });

    // Simulate worker A crash / lease expiry before completing NodeExecution.
    await prisma.execution.update({
      where: { id: fx.executionId },
      data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
    });

    const spyGenerate = vi.fn();
    const workerBRunner = new DeterministicWorkflowRunner({
      prisma,
      workerId: 'llm-recovery-worker-b',
      lifecycleRepo,
      nodeRepo,
      llmInvocationRepo: invocationRepo,
      llmProvider: { provider: 'gemini', model: 'gemini-2.5-flash', generateText: spyGenerate },
    });

    const recovered = await workerBRunner.runExecution(fx.executionId, {
      recoverExpiredLease: true,
    });
    expect(recovered.outcome).toBe('completed');
    expect(spyGenerate).not.toHaveBeenCalled();

    const inv = await invocationRepo.getInvocationForNode(fx.executionId, 'llm-1');
    expect(inv?.status).toBe(LlmInvocationStatus.COMPLETED);
  });

  it('marks ambiguous in-flight REQUEST_STARTED as OUTCOME_UNKNOWN on recovery without repeating the call', async () => {
    const fx = await createLlmExecutionFixture(
      buildInputLlmOutputGraph(),
      'Ambiguous in-flight prompt',
    );
    const workerA = { workerId: 'llm-ambig-a' };
    const started = await lifecycleRepo.startExecution(workerA, {
      executionId: fx.executionId,
      leaseDurationMs: 1_000,
    });
    const inputNode = await nodeRepo.startNodeAttempt(workerA, {
      executionId: fx.executionId,
      expectedExecutionLeaseToken: started.leaseToken!,
      nodeId: 'input-1',
    });
    await nodeRepo.completeNodeAttempt(workerA, {
      executionId: fx.executionId,
      expectedExecutionLeaseToken: started.leaseToken!,
      nodeId: 'input-1',
      expectedAttempt: inputNode.nodeExecution.attempt,
      output: { prompt: 'Ambiguous in-flight prompt' },
    });
    const llmNode = await nodeRepo.startNodeAttempt(workerA, {
      executionId: fx.executionId,
      expectedExecutionLeaseToken: started.leaseToken!,
      nodeId: 'llm-1',
    });
    const fp = computeLlmRequestFingerprint({
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      prompt: 'Ambiguous in-flight prompt',
      maxOutputTokens: 128,
    });
    await invocationRepo.beginInvocation(workerA, {
      executionId: fx.executionId,
      expectedExecutionLeaseToken: started.leaseToken!,
      nodeExecutionId: llmNode.nodeExecution.id,
      nodeId: 'llm-1',
      nodeAttempt: llmNode.nodeExecution.attempt,
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      requestFingerprint: fp,
    });

    // Duplicate beginInvocation on same (executionId, nodeId) is blocked by uniqueness.
    await expect(
      invocationRepo.beginInvocation(workerA, {
        executionId: fx.executionId,
        expectedExecutionLeaseToken: started.leaseToken!,
        nodeExecutionId: llmNode.nodeExecution.id,
        nodeId: 'llm-1',
        nodeAttempt: llmNode.nodeExecution.attempt,
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        requestFingerprint: fp,
      }),
    ).rejects.toBeInstanceOf(LlmInvocationConflictError);

    await prisma.execution.update({
      where: { id: fx.executionId },
      data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
    });

    const spyGenerate = vi.fn();
    const workerBRunner = new DeterministicWorkflowRunner({
      prisma,
      workerId: 'llm-ambig-b',
      lifecycleRepo,
      nodeRepo,
      llmInvocationRepo: invocationRepo,
      llmProvider: { provider: 'gemini', model: 'gemini-2.5-flash', generateText: spyGenerate },
    });

    await expect(
      workerBRunner.runExecution(fx.executionId, { recoverExpiredLease: true }),
    ).rejects.toBeInstanceOf(LlmOutcomeUnknownError);
    expect(spyGenerate).not.toHaveBeenCalled();

    const inv = await invocationRepo.getInvocationForNode(fx.executionId, 'llm-1');
    expect(inv?.status).toBe(LlmInvocationStatus.OUTCOME_UNKNOWN);

    const execRow = await prisma.execution.findUnique({ where: { id: fx.executionId } });
    expect(execRow?.status).toBe(ExecutionStatus.FAILED);
    expect(execRow?.error).toMatchObject({ code: 'LLM_OUTCOME_UNKNOWN', retryable: false });

    const nodeRow = await prisma.nodeExecution.findUnique({
      where: { executionId_nodeId: { executionId: fx.executionId, nodeId: 'llm-1' } },
    });
    expect(nodeRow?.status).toBe(NodeExecutionStatus.FAILED);
  });

  it('prevents a stale worker from storing a response or mutating invocation state after lease loss', async () => {
    const fx = await createLlmExecutionFixture(
      buildInputLlmOutputGraph(),
      'Lease loss during provider call',
    );
    let releaseProvider!: (val: { text: string; provider: 'gemini'; model: string }) => void;
    const provider: LlmProvider = {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      generateText: () =>
        new Promise((resolve) => {
          releaseProvider = resolve;
        }),
    };

    const runner = new DeterministicWorkflowRunner({
      prisma,
      workerId: 'llm-stale-a',
      lifecycleRepo,
      nodeRepo,
      llmInvocationRepo: invocationRepo,
      llmProvider: provider,
    });

    const runPromise = runner.runExecution(fx.executionId, { leaseDurationMs: 1_000 });

    // Wait until REQUEST_STARTED is persisted.
    for (let i = 0; i < 40; i += 1) {
      const inv = await invocationRepo.getInvocationForNode(fx.executionId, 'llm-1');
      if (inv?.status === LlmInvocationStatus.REQUEST_STARTED) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    // Expire and reclaim with worker B.
    await prisma.execution.update({
      where: { id: fx.executionId },
      data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
    });
    const reclaimed = await lifecycleRepo.reclaimExpiredExecutionLease(
      { workerId: 'llm-owner-b' },
      { executionId: fx.executionId, leaseDurationMs: 30_000 },
    );
    const stolenToken = reclaimed.leaseToken!;

    // Stale worker A receives a late response — must fail with ExecutionLeaseLostError and NOT store response.
    releaseProvider({
      text: 'Late stale response',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
    });

    await expect(runPromise).rejects.toBeInstanceOf(ExecutionLeaseLostError);

    const invAfter = await invocationRepo.getInvocationForNode(fx.executionId, 'llm-1');
    expect(invAfter?.status).toBe(LlmInvocationStatus.REQUEST_STARTED);
    expect(invAfter?.response).toBeNull();

    const execAfter = await prisma.execution.findUnique({ where: { id: fx.executionId } });
    expect(execAfter?.leaseOwner).toBe('llm-owner-b');
    expect(execAfter?.leaseToken).toBe(stolenToken);
    expect(execAfter?.status).toBe(ExecutionStatus.RUNNING);
  });

  it('persists ambiguous provider timeout errors cleanly as OUTCOME_UNKNOWN', async () => {
    const fx = await createLlmExecutionFixture(buildInputLlmOutputGraph(), 'Trigger timeout');
    const provider: LlmProvider = {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      generateText: async () => {
        throw new LlmProviderError(
          'ambiguous_outcome',
          'LLM_REQUEST_TIMEOUT',
          'Gemini request timed out after 1000ms.',
        );
      },
    };
    const runner = new DeterministicWorkflowRunner({
      prisma,
      workerId: 'llm-timeout-worker',
      lifecycleRepo,
      nodeRepo,
      llmInvocationRepo: invocationRepo,
      llmProvider: provider,
    });

    await expect(runner.runExecution(fx.executionId)).rejects.toBeInstanceOf(
      LlmOutcomeUnknownError,
    );
    const inv = await invocationRepo.getInvocationForNode(fx.executionId, 'llm-1');
    expect(inv?.status).toBe(LlmInvocationStatus.OUTCOME_UNKNOWN);
  });
});
