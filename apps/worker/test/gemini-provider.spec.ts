import { describe, expect, it, vi } from 'vitest';
import {
  GeminiLlmProvider,
  LlmProviderError,
  type GeminiInteractionLike,
  type GeminiInteractionsClientLike,
} from '../src/llm/index.js';

function createFakeClient(
  impl: GeminiInteractionsClientLike['interactions']['create'],
): GeminiInteractionsClientLike {
  return {
    interactions: {
      create: vi.fn(impl),
    },
  };
}

describe('GeminiLlmProvider (Official @google/genai Interactions API Adapter)', () => {
  it('sends stateless single-request parameters and normalizes response + usage', async () => {
    let capturedParams: unknown;
    let capturedOptions: unknown;
    const fakeClient = createFakeClient(async (params, options) => {
      capturedParams = params;
      capturedOptions = options;
      return {
        id: 'int_abc123',
        model: 'gemini-2.5-flash',
        status: 'completed',
        output_text: 'Deterministic summary text.',
        usage: {
          total_input_tokens: 18,
          total_output_tokens: 6,
          total_tokens: 24,
        },
      };
    });

    const provider = new GeminiLlmProvider({
      apiKey: 'AIzaTestFakeKey1234567890',
      model: 'gemini-2.5-flash',
      clientFactory: () => fakeClient,
    });

    const result = await provider.generateText({
      model: 'gemini-2.5-flash',
      prompt: 'Summarize this diff.',
      systemInstruction: 'Reply in one short sentence.',
      maxOutputTokens: 128,
      timeoutMs: 5_000,
    });

    expect(capturedParams).toEqual({
      model: 'gemini-2.5-flash',
      input: 'Summarize this diff.',
      system_instruction: 'Reply in one short sentence.',
      store: false,
      stream: false,
      automatic_continuation: false,
      generation_config: {
        max_output_tokens: 128,
      },
    });
    expect(capturedOptions).toMatchObject({
      retries: { strategy: 'none' },
      maxRetries: 0,
    });
    expect((capturedOptions as { signal?: AbortSignal }).signal).toBeInstanceOf(AbortSignal);
    expect(result).toEqual({
      text: 'Deterministic summary text.',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      interactionId: 'int_abc123',
      status: 'completed',
      usage: {
        inputTokens: 18,
        outputTokens: 6,
        totalTokens: 24,
      },
    });
  });

  it('omits unavailable optional usage/metadata without fabricating token counts', async () => {
    const fakeClient = createFakeClient(async (): Promise<GeminiInteractionLike> => ({
      output_text: 'Bare text response.',
    }));
    const provider = new GeminiLlmProvider({
      apiKey: 'AIzaTestFakeKey1234567890',
      model: 'gemini-2.5-flash',
      clientFactory: () => fakeClient,
    });

    const result = await provider.generateText({
      model: 'gemini-2.5-flash',
      prompt: 'Say hi.',
      maxOutputTokens: 32,
      timeoutMs: 5_000,
    });

    expect(result).toEqual({
      text: 'Bare text response.',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
    });
    expect('usage' in result).toBe(false);
    expect('interactionId' in result).toBe(false);
  });

  it('rejects empty, whitespace-only, or non-completion responses as confirmed failures', async () => {
    const emptyClient = createFakeClient(async () => ({
      status: 'completed',
      output_text: '   \n',
    }));
    const failedClient = createFakeClient(async () => ({
      status: 'failed',
      output_text: 'partial',
    }));

    const p1 = new GeminiLlmProvider({
      apiKey: 'fake-key',
      model: 'gemini-2.5-flash',
      clientFactory: () => emptyClient,
    });
    await expect(
      p1.generateText({
        model: 'gemini-2.5-flash',
        prompt: 'Hi',
        maxOutputTokens: 32,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({
      name: 'LlmProviderError',
      classification: 'confirmed_failure',
      code: 'LLM_EMPTY_RESPONSE',
    });

    const p2 = new GeminiLlmProvider({
      apiKey: 'fake-key',
      model: 'gemini-2.5-flash',
      clientFactory: () => failedClient,
    });
    await expect(
      p2.generateText({
        model: 'gemini-2.5-flash',
        prompt: 'Hi',
        maxOutputTokens: 32,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({
      name: 'LlmProviderError',
      classification: 'confirmed_failure',
      code: 'LLM_PROVIDER_ERROR',
    });
  });

  it('classifies HTTP 401/403, 404, 429, 500, and 400 cleanly and strips API keys/prompts', async () => {
    const apiKey = 'AIzaSuperSecretFakeKeyValue999';
    const sensitivePrompt = 'TOP SECRET WORKFLOW PROMPT TEXT 123456';
    const cases: Array<{
      readonly status: number;
      readonly expectedCode: string;
      readonly expectedClassification: string;
    }> = [
      { status: 401, expectedCode: 'LLM_AUTH_FAILED', expectedClassification: 'confirmed_failure' },
      { status: 403, expectedCode: 'LLM_AUTH_FAILED', expectedClassification: 'confirmed_failure' },
      {
        status: 404,
        expectedCode: 'LLM_MODEL_NOT_FOUND',
        expectedClassification: 'confirmed_failure',
      },
      {
        status: 429,
        expectedCode: 'LLM_RATE_LIMITED',
        expectedClassification: 'confirmed_failure',
      },
      {
        status: 500,
        expectedCode: 'LLM_PROVIDER_UNAVAILABLE',
        expectedClassification: 'confirmed_failure',
      },
      { status: 400, expectedCode: 'LLM_BAD_REQUEST', expectedClassification: 'confirmed_failure' },
      {
        status: 504,
        expectedCode: 'LLM_REQUEST_TIMEOUT',
        expectedClassification: 'ambiguous_outcome',
      },
    ];

    for (const tc of cases) {
      const client = createFakeClient(async () => {
        const err = Object.assign(
          new Error(`Upstream error echoing ${apiKey} and ${sensitivePrompt}`),
          { status: tc.status },
        );
        throw err;
      });
      const provider = new GeminiLlmProvider({
        apiKey,
        model: 'gemini-2.5-flash',
        clientFactory: () => client,
      });

      let caught: unknown;
      try {
        await provider.generateText({
          model: 'gemini-2.5-flash',
          prompt: sensitivePrompt,
          maxOutputTokens: 32,
          timeoutMs: 5_000,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(LlmProviderError);
      const llmErr = caught as LlmProviderError;
      expect(llmErr.code).toBe(tc.expectedCode);
      expect(llmErr.classification).toBe(tc.expectedClassification);
      expect(llmErr.httpStatus).toBe(tc.status);
      expect(llmErr.message).not.toContain(apiKey);
      expect(llmErr.message).not.toContain(sensitivePrompt);
    }
  });

  it('classifies local timeouts, caller abort signals, and network errors as ambiguous_outcome', async () => {
    const timeoutClient = createFakeClient(
      async (_params, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            const abortErr = new Error('aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        }),
    );
    const timeoutProvider = new GeminiLlmProvider({
      apiKey: 'fake-key',
      model: 'gemini-2.5-flash',
      clientFactory: () => timeoutClient,
    });
    await expect(
      timeoutProvider.generateText({
        model: 'gemini-2.5-flash',
        prompt: 'Slow call',
        maxOutputTokens: 32,
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({
      classification: 'ambiguous_outcome',
      code: 'LLM_REQUEST_TIMEOUT',
    });

    const controller = new AbortController();
    const abortProvider = new GeminiLlmProvider({
      apiKey: 'fake-key',
      model: 'gemini-2.5-flash',
      clientFactory: () => timeoutClient,
    });
    const promise = abortProvider.generateText({
      model: 'gemini-2.5-flash',
      prompt: 'Abortable call',
      maxOutputTokens: 32,
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    controller.abort(new Error('lease lost'));
    await expect(promise).rejects.toMatchObject({
      classification: 'ambiguous_outcome',
      code: 'LLM_REQUEST_ABORTED',
    });

    const netClient = createFakeClient(async () => {
      throw new TypeError('fetch failed: ECONNRESET');
    });
    const netProvider = new GeminiLlmProvider({
      apiKey: 'fake-key',
      model: 'gemini-2.5-flash',
      clientFactory: () => netClient,
    });
    await expect(
      netProvider.generateText({
        model: 'gemini-2.5-flash',
        prompt: 'Network reset',
        maxOutputTokens: 32,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({
      classification: 'ambiguous_outcome',
      code: 'LLM_AMBIGUOUS_NETWORK_ERROR',
    });
  });
});
