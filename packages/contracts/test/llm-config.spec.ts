import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  LLM_DEFAULT_MAX_TOKENS,
  LLM_MAX_TOKENS_MAX,
  LLM_MAX_TOKENS_MIN,
  LLM_PROMPT_LITERAL_MAX_LENGTH,
  LLM_SUPPORTED_PROVIDERS,
  LLM_SYSTEM_INSTRUCTION_MAX_LENGTH,
  LlmInvocationResultSchema,
  LlmNodeConfigSchema,
  LlmPromptBindingSchema,
  LlmPromptLiteralBindingSchema,
  LlmProviderSchema,
  LlmTokenUsageSchema,
  WorkflowGraphSchema,
  WorkflowNodeSchema,
  type LlmInvocationResult,
  type LlmNodeConfig,
  type LlmPromptBinding,
  type LlmPromptLiteralBinding,
  type LlmProvider,
  type ReferenceBinding,
  type WorkflowGraph,
  type WorkflowNode,
} from '../src/index.js';

describe('LLM Node Configuration Schema (Phase 3D-B Gemini)', () => {
  it('infers exact Gemini-only strict contract types', () => {
    expectTypeOf<LlmProvider>().toEqualTypeOf<'gemini'>();
    expectTypeOf<LlmPromptLiteralBinding>().toEqualTypeOf<{
      type: 'literal';
      value: string;
    }>();
    expectTypeOf<LlmPromptBinding>().toEqualTypeOf<LlmPromptLiteralBinding | ReferenceBinding>();
    expectTypeOf<LlmNodeConfig>().toMatchTypeOf<{
      provider: 'gemini';
      prompt: LlmPromptBinding;
      systemInstruction?: string | undefined;
      maxTokens?: number | undefined;
    }>();
    expect(LLM_SUPPORTED_PROVIDERS).toEqual(['gemini']);
    expect(LLM_DEFAULT_MAX_TOKENS).toBe(1024);
  });

  it('accepts valid Gemini configuration with literal prompt, input ref, or node_output ref', () => {
    const literalConfig: LlmNodeConfig = {
      provider: 'gemini',
      prompt: { type: 'literal', value: 'Summarize the change in one sentence.' },
      systemInstruction: 'Respond concisely.',
      maxTokens: 256,
    };
    expect(LlmNodeConfigSchema.parse(literalConfig)).toEqual(literalConfig);

    const inputRefConfig: LlmNodeConfig = {
      provider: 'gemini',
      prompt: {
        type: 'reference',
        reference: { source: 'input', field: 'prompt', path: [] },
      },
    };
    expect(LlmNodeConfigSchema.parse(inputRefConfig)).toEqual(inputRefConfig);

    const nodeRefConfig: LlmNodeConfig = {
      provider: 'gemini',
      prompt: {
        type: 'reference',
        reference: { source: 'node_output', nodeId: 'transform-1', path: ['formattedPrompt'] },
      },
      maxTokens: LLM_MAX_TOKENS_MAX,
    };
    expect(LlmNodeConfigSchema.parse(nodeRefConfig)).toEqual(nodeRefConfig);
  });

  it('rejects unsupported providers, model overrides, apiKey, and unknown properties', () => {
    for (const provider of ['openai', 'anthropic', 'google', 'mistral', '']) {
      expect(LlmProviderSchema.safeParse(provider).success).toBe(false);
      expect(
        LlmNodeConfigSchema.safeParse({
          provider,
          prompt: { type: 'literal', value: 'Hello' },
        }).success,
      ).toBe(false);
    }

    expect(
      LlmNodeConfigSchema.safeParse({
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        prompt: { type: 'literal', value: 'Hello' },
      }).success,
    ).toBe(false);

    expect(
      LlmNodeConfigSchema.safeParse({
        provider: 'gemini',
        apiKey: 'fake-key-should-be-rejected',
        prompt: { type: 'literal', value: 'Hello' },
      }).success,
    ).toBe(false);

    expect(
      LlmNodeConfigSchema.safeParse({
        provider: 'gemini',
        temperature: 0.5,
        prompt: { type: 'literal', value: 'Hello' },
      }).success,
    ).toBe(false);

    expect(
      LlmNodeConfigSchema.safeParse({
        provider: 'gemini',
        responseFormat: 'json',
        prompt: { type: 'literal', value: 'Hello' },
      }).success,
    ).toBe(false);
  });

  it('rejects missing, empty, whitespace-only, or oversized prompt and systemInstruction', () => {
    expect(LlmNodeConfigSchema.safeParse({ provider: 'gemini' }).success).toBe(false);
    expect(LlmPromptLiteralBindingSchema.safeParse({ type: 'literal', value: '' }).success).toBe(
      false,
    );
    expect(
      LlmPromptLiteralBindingSchema.safeParse({ type: 'literal', value: '   \n' }).success,
    ).toBe(false);
    expect(
      LlmPromptBindingSchema.safeParse({
        type: 'literal',
        value: 'x'.repeat(LLM_PROMPT_LITERAL_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);

    expect(
      LlmNodeConfigSchema.safeParse({
        provider: 'gemini',
        prompt: { type: 'literal', value: 'Hello' },
        systemInstruction: '   ',
      }).success,
    ).toBe(false);
    expect(
      LlmNodeConfigSchema.safeParse({
        provider: 'gemini',
        prompt: { type: 'literal', value: 'Hello' },
        systemInstruction: 's'.repeat(LLM_SYSTEM_INSTRUCTION_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it('validates maxTokens bounds and rejects explicit undefined optional fields', () => {
    for (const invalidTokens of [0, -1, 1.5, LLM_MAX_TOKENS_MAX + 1, Number.NaN]) {
      expect(
        LlmNodeConfigSchema.safeParse({
          provider: 'gemini',
          prompt: { type: 'literal', value: 'Hello' },
          maxTokens: invalidTokens,
        }).success,
      ).toBe(false);
    }

    expect(
      LlmNodeConfigSchema.safeParse({
        provider: 'gemini',
        prompt: { type: 'literal', value: 'Hello' },
        maxTokens: LLM_MAX_TOKENS_MIN,
      }).success,
    ).toBe(true);

    expect(
      LlmNodeConfigSchema.safeParse({
        provider: 'gemini',
        prompt: { type: 'literal', value: 'Hello' },
        systemInstruction: undefined,
      }).success,
    ).toBe(false);

    expect(
      LlmNodeConfigSchema.safeParse({
        provider: 'gemini',
        prompt: { type: 'literal', value: 'Hello' },
        maxTokens: undefined,
      }).success,
    ).toBe(false);
  });

  it('rejects malformed reference bindings and stays JSON-serializable inside WorkflowGraph', () => {
    expect(
      LlmPromptBindingSchema.safeParse({
        type: 'reference',
        reference: { source: 'invalid', field: 'prompt', path: [] },
      }).success,
    ).toBe(false);

    const node: WorkflowNode = {
      id: 'llm-1',
      type: 'LLM',
      position: { x: 240, y: 120 },
      config: {
        provider: 'gemini',
        prompt: {
          type: 'reference',
          reference: { source: 'input', field: 'prompt', path: [] },
        },
        systemInstruction: 'Be concise.',
        maxTokens: 512,
      },
    };
    const graph: WorkflowGraph = { nodes: [node], edges: [] };
    expect(WorkflowNodeSchema.safeParse(node).success).toBe(true);
    expect(WorkflowGraphSchema.safeParse(JSON.parse(JSON.stringify(graph))).success).toBe(true);
  });

  it('validates normalized LlmInvocationResult and optional token usage strictly', () => {
    const withUsage: LlmInvocationResult = {
      text: 'Hello from Gemini.',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      interactionId: 'int_123',
      status: 'completed',
      usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
    };
    expect(LlmInvocationResultSchema.parse(withUsage)).toEqual(withUsage);

    const withoutUsage: LlmInvocationResult = {
      text: 'Minimal valid response.',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
    };
    expect(LlmInvocationResultSchema.parse(withoutUsage)).toEqual(withoutUsage);

    expect(LlmTokenUsageSchema.safeParse({ inputTokens: -1 }).success).toBe(false);
    expect(LlmInvocationResultSchema.safeParse({ ...withoutUsage, text: '' }).success).toBe(false);
    expect(
      LlmInvocationResultSchema.safeParse({ ...withoutUsage, thoughts: 'secret chain' }).success,
    ).toBe(false);
  });
});
