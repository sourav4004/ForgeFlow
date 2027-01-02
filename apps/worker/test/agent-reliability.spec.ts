import { VerificationQuota } from '../src/agent/quota.js';
import { it, expect, vi } from 'vitest';
import { agentTools } from '@flowforge/contracts';
import { FinishReason, type Part } from '@google/genai';
import { GeminiAgentProvider } from '../src/agent/provider.js';
const base = { question: 'private', comparison: true, documents: [], history: [] };
const plan = {
  ...base,
  declarations: Object.values(agentTools).map((t) => t.declaration),
  observations: [],
};
const signal = new AbortController().signal;
const finish = { functionCall: { name: 'finish', args: { sufficient: true } } };
const partial = { functionCall: { ...finish.functionCall, willContinue: true } };
it.each<[string, Part[], FinishReason?, number?, boolean?]>([
  ['MISSING_CANDIDATE', [], FinishReason.STOP, 0],
  ['UNEXPECTED_CANDIDATE_COUNT', [finish], FinishReason.STOP, 2],
  ['MAX_TOKENS', [partial], FinishReason.MAX_TOKENS],
  ['MAX_TOKENS', [], FinishReason.MAX_TOKENS],
  ['SAFETY', [], FinishReason.SAFETY],
  ['UNEXPECTED_FINISH_REASON', [finish], FinishReason.OTHER],
  ['MISSING_PARTS', []],
  ['MISSING_FUNCTION_CALL', [{ text: 'private' }]],
  ['MULTIPLE_FUNCTION_CALLS', [finish, finish]],
  ['INCOMPLETE_FUNCTION_CALL', [partial]],
  ['THOUGHT_FUNCTION_CALL', [{ ...finish, thought: true, thoughtSignature: 'private' }]],
  ['UNDECLARED_FUNCTION', [{ functionCall: { name: 'private', args: {} } }]],
  ['INVALID_FUNCTION_ARGUMENTS', [{ functionCall: { name: 'finish' } }]],
  ['INVALID_FUNCTION_ARGUMENTS', [{ functionCall: { name: 'finish', args: 'private' as never } }]],
  [
    'INVALID_ACTION_SCHEMA',
    [{ functionCall: { name: 'finish', args: { sufficient: 'private' } } }],
  ],
  ['MALFORMED_FINAL', [{ text: 'private' }], FinishReason.STOP, 1, true],
  ['MALFORMED_FINAL', [{ text: '{}' }], FinishReason.STOP, 1, true],
  ['EMPTY_FINAL', [{ text: '  ' }], FinishReason.STOP, 1, true],
  ['UNEXPECTED_FINAL_CALL', [finish], FinishReason.STOP, 1, true],
])(
  'classifies %s without payload disclosure',
  async (category, parts, finishReason = FinishReason.STOP, count = 1, final = false) => {
    const onDiagnostic = vi.fn();
    const p = new GeminiAgentProvider({
      apiKey: 'private',
      model: 'gemini-3.6-flash',
      onDiagnostic,
      generateContent: async () => ({
        candidates: Array.from({ length: count }, () => ({ finishReason, content: { parts } })),
        usageMetadata: {
          promptTokenCount: 2208,
          thoughtsTokenCount: 368,
          candidatesTokenCount: 12,
          totalTokenCount: 2588,
        },
      }),
    });
    const deadline = new Date(Date.now() + 90000);
    await expect(
      final
        ? p.final({ ...base, sources: [] }, signal, deadline, 11591)
        : p.plan(plan, signal, deadline, 11591),
    ).rejects.toMatchObject({ classification: 'confirmed_failure', reportedTokens: 2588 });
    expect(onDiagnostic).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        category,
        operation: final ? 'FINAL' : 'PLAN',
        turn: final ? null : 1,
        model: p.model,
        candidateCount: count,
        input: 2208,
        output: 12,
        thinking: 368,
        total: 2588,
        allowance: final ? 1536 : 768,
        remainingTokens: 11591,
        remainingMs: expect.any(Number),
        durationMs: expect.any(Number),
      }),
    );
    expect(JSON.stringify(onDiagnostic.mock.calls)).not.toContain('private');
  },
);
it('reserves the full allowance and preserves unknown usage', async () => {
  const p = new GeminiAgentProvider({
    apiKey: 'fake',
    model: 'gemini-3.6-flash',
    generateContent: async () => ({
      candidates: [{ finishReason: FinishReason.STOP, content: { parts: [finish] } }],
    }),
  });
  expect(p.estimate(plan) - p.estimate({ ...plan, outputAllowance: 384 })).toBe(384);
  expect(await p.plan(plan, signal)).toEqual({ decision: finish.functionCall, tokens: null });
});

it('shares five slots, waits before the sixth dispatch and recomputes the final timeout', async () => {
  vi.useFakeTimers();
  try {
    const deadline = new Date(Date.now() + 90000);
    const quota = new VerificationQuota(
      undefined,
      (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    );
    for (let n = 0; n < 5; n++) {
      quota.record('plan');
      vi.advanceTimersByTime(10000);
    }
    await quota.wait('query', signal, deadline);
    quota.record('query');
    const wait = quota.wait('final', signal, deadline);
    expect(quota.waits[0]).toMatchObject({ delayMs: 11000, outcome: 'waiting' });
    await vi.advanceTimersByTimeAsync(11000);
    await wait;
    quota.record('final');
    let timeout;
    const p = new GeminiAgentProvider({
      model: 'gemini-3.6-flash',
      apiKey: 'fake',
      generateContent: async (req) => {
        timeout = req.config?.httpOptions?.timeout;
        return {
          candidates: [
            {
              finishReason: FinishReason.STOP,
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      status: 'ANSWERED',
                      answer: 'ok',
                      citations: [{ sourceId: 'source-1' }],
                    }),
                  },
                ],
              },
            },
          ],
        };
      },
    });
    await p.final({ ...base, sources: [] }, signal, deadline);
    expect(timeout).toBe(29000);
  } finally {
    vi.useRealTimers();
  }
});
it('blocks impossible waits and cancels without consuming a slot', async () => {
  const q = new VerificationQuota({ model: 1, embedding: 1 });
  q.record('document');
  expect(() => q.record('query')).toThrow('QUOTA_LIMIT');
  await expect(q.wait('query', signal, new Date(Date.now() + 15000))).rejects.toThrow('DEADLINE');
  const controller = new AbortController();
  const wait = q.wait('query', controller.signal, new Date(Date.now() + 90000));
  controller.abort();
  await expect(wait).rejects.toThrow();
  expect(q.waits.map((e) => e.outcome)).toEqual(['deadline', 'cancelled']);
});

it('fails closed when a scheduled wakeup arrives after the deadline', async () => {
  vi.useFakeTimers();
  try {
    const quota = new VerificationQuota({ model: 1, embedding: 1 }, async () => {
      vi.advanceTimersByTime(65000);
    });
    quota.record('plan');
    await expect(quota.wait('final', signal, new Date(Date.now() + 62000))).rejects.toThrow(
      'DEADLINE',
    );
    expect(quota.waits[0]?.outcome).toBe('deadline');
  } finally {
    vi.useRealTimers();
  }
});
