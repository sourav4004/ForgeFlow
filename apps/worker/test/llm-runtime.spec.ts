import { UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import type { WorkflowGraph } from '@flowforge/contracts';
import { loadAndValidateWorkerConfig, WorkerConfigError } from '../src/config/worker-config.js';
import { processExecutionQueueJob } from '../src/consumer/execution-job-processor.js';
import {
  computeLlmRequestFingerprint,
  LlmOutcomeUnknownError,
  LlmProviderNotConfiguredError,
  LlmProviderRequestError,
  planLinearWorkflow,
  resolveLlmPromptText,
  UnsupportedWorkflowShapeError,
} from '../src/runtime/index.js';

describe('Phase 3D-B LLM Config, Planner & Job Classification', () => {
  const baseEnv = {
    DATABASE_URL: 'postgresql://postgres:pass@127.0.0.1:5432/flowforge_test?schema=public',
    REDIS_URL: 'redis://127.0.0.1:6379/1',
  };

  it('keeps deterministic workers runnable without Gemini env vars and enforces paired GEMINI_API_KEY/GEMINI_MODEL', () => {
    const withoutLlm = loadAndValidateWorkerConfig(baseEnv);
    expect(withoutLlm.llm).toBeNull();

    expect(() =>
      loadAndValidateWorkerConfig({
        ...baseEnv,
        GEMINI_API_KEY: 'fake-key-only',
      }),
    ).toThrow(WorkerConfigError);

    expect(() =>
      loadAndValidateWorkerConfig({
        ...baseEnv,
        GEMINI_MODEL: 'gemini-2.5-flash',
      }),
    ).toThrow(WorkerConfigError);

    const withLlm = loadAndValidateWorkerConfig({
      ...baseEnv,
      GEMINI_API_KEY: 'fake-key',
      GEMINI_MODEL: 'gemini-2.5-flash',
      LLM_REQUEST_TIMEOUT_MS: '15000',
    });
    expect(withLlm.llm).toEqual({
      provider: 'gemini',
      apiKey: 'fake-key',
      model: 'gemini-2.5-flash',
      requestTimeoutMs: 15_000,
    });
  });

  it('plans INPUT -> LLM -> OUTPUT and INPUT -> TRANSFORM -> LLM -> OUTPUT and rejects branching', () => {
    const directLlmGraph: WorkflowGraph = {
      nodes: [
        {
          id: 'in-1',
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
            systemInstruction: 'Be concise.',
            maxTokens: 256,
          },
        },
        {
          id: 'out-1',
          type: 'OUTPUT',
          position: { x: 480, y: 0 },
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
        { id: 'e1', source: 'in-1', target: 'llm-1' },
        { id: 'e2', source: 'llm-1', target: 'out-1' },
      ],
    };

    const plan1 = planLinearWorkflow(directLlmGraph);
    expect(plan1.orderedNodes.map((n) => n.type)).toEqual(['INPUT', 'LLM', 'OUTPUT']);

    const transformLlmGraph: WorkflowGraph = {
      nodes: [
        directLlmGraph.nodes[0]!,
        {
          id: 'tx-1',
          type: 'TRANSFORM',
          position: { x: 200, y: 0 },
          config: {
            rules: [
              {
                operation: 'template_string',
                targetKey: 'formatted',
                segments: [
                  { type: 'text', text: 'Summarize: ' },
                  {
                    type: 'reference',
                    reference: { source: 'input', field: 'prompt', path: [] },
                  },
                ],
              },
            ],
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
              reference: { source: 'node_output', nodeId: 'tx-1', path: ['formatted'] },
            },
          },
        },
        directLlmGraph.nodes[2]!,
      ],
      edges: [
        { id: 'e1', source: 'in-1', target: 'tx-1' },
        { id: 'e2', source: 'tx-1', target: 'llm-1' },
        { id: 'e3', source: 'llm-1', target: 'out-1' },
      ],
    };

    const plan2 = planLinearWorkflow(transformLlmGraph);
    expect(plan2.orderedNodes.map((n) => n.type)).toEqual(['INPUT', 'TRANSFORM', 'LLM', 'OUTPUT']);

    const branchedGraph: WorkflowGraph = {
      ...directLlmGraph,
      nodes: [
        ...directLlmGraph.nodes,
        {
          id: 'out-2',
          type: 'OUTPUT',
          position: { x: 480, y: 160 },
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
      edges: [...directLlmGraph.edges, { id: 'e3', source: 'llm-1', target: 'out-2' }],
    };
    expect(() => planLinearWorkflow(branchedGraph)).toThrow(UnsupportedWorkflowShapeError);
  });

  it('resolves prompt bindings safely and hashes canonical LLM request fingerprints', () => {
    const resolvedInputs = {
      inputNodeId: 'in-1',
      completedOutputs: new Map([
        ['in-1', { prompt: 'Explain leases.' }],
        ['tx-1', { formatted: 'Task: Explain leases.' }],
      ]),
    };

    expect(
      resolveLlmPromptText({ type: 'literal', value: 'Static instruction.' }, resolvedInputs),
    ).toBe('Static instruction.');
    expect(
      resolveLlmPromptText(
        { type: 'reference', reference: { source: 'input', field: 'prompt', path: [] } },
        resolvedInputs,
      ),
    ).toBe('Explain leases.');
    expect(
      resolveLlmPromptText(
        {
          type: 'reference',
          reference: { source: 'node_output', nodeId: 'tx-1', path: ['formatted'] },
        },
        resolvedInputs,
      ),
    ).toBe('Task: Explain leases.');

    const fp1 = computeLlmRequestFingerprint({
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      systemInstruction: 'sys',
      prompt: 'hi',
      maxOutputTokens: 128,
    });
    const fp2 = computeLlmRequestFingerprint({
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      systemInstruction: 'sys',
      prompt: 'hi',
      maxOutputTokens: 256,
    });
    expect(fp1).toMatch(/^[a-f0-9]{64}$/);
    expect(fp1).not.toBe(fp2);
  });

  it('maps LLM_PROVIDER_NOT_CONFIGURED, LLM_PROVIDER_FAILED, and LLM_OUTCOME_UNKNOWN to BullMQ UnrecoverableError', async () => {
    const jobPayload = {
      schemaVersion: 1,
      outboxEventId: '11111111-1111-4111-8111-111111111111',
      executionId: '22222222-2222-4222-8222-222222222222',
    };

    for (const err of [
      new LlmProviderNotConfiguredError('missing creds'),
      new LlmProviderRequestError('429 rate limited'),
      new LlmOutcomeUnknownError('timed out'),
    ]) {
      const runExecution = vi.fn().mockRejectedValue(err);
      await expect(
        processExecutionQueueJob(jobPayload, {
          runner: { runExecution },
          executionLeaseDurationMs: 60_000,
        }),
      ).rejects.toBeInstanceOf(UnrecoverableError);
    }
  });
});
