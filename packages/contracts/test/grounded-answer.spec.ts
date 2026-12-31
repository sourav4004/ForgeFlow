import { describe, expect, it } from 'vitest';
import {
  formatRagSourceId,
  GROUNDED_ANSWER_MAX_LENGTH,
  GROUNDED_MAX_CITATIONS,
  GroundedAnswerResultSchema,
  GroundedLlmDraftSchema,
  GroundedLlmNodeOutputSchema,
  LlmInvocationResultSchema,
  LlmNodeConfigSchema,
} from '../src/index.js';

describe('Phase 3E-B.3A Grounded Answer & Citation Contracts', () => {
  it('formats deterministic 1-based source IDs and rejects invalid indices', () => {
    expect(formatRagSourceId(0)).toBe('source-1');
    expect(formatRagSourceId(4)).toBe('source-5');
    expect(() => formatRagSourceId(-1)).toThrow(RangeError);
    expect(() => formatRagSourceId(1.5)).toThrow(RangeError);
  });

  it('supports opt-in responseMode on LlmNodeConfigSchema while preserving legacy configs', () => {
    const legacy = LlmNodeConfigSchema.parse({
      provider: 'gemini',
      prompt: { type: 'literal', value: 'Hello' },
    });
    expect(legacy.responseMode).toBeUndefined();

    expect(
      LlmNodeConfigSchema.parse({
        provider: 'gemini',
        prompt: { type: 'literal', value: 'Hello' },
        responseMode: 'text',
      }).responseMode,
    ).toBe('text');

    expect(
      LlmNodeConfigSchema.parse({
        provider: 'gemini',
        prompt: { type: 'literal', value: 'Hello' },
        responseMode: 'grounded_rag_answer',
      }).responseMode,
    ).toBe('grounded_rag_answer');

    expect(
      LlmNodeConfigSchema.safeParse({
        provider: 'gemini',
        prompt: { type: 'literal', value: 'Hello' },
        responseMode: undefined,
      }).success,
    ).toBe(false);

    expect(
      LlmNodeConfigSchema.safeParse({
        provider: 'gemini',
        prompt: { type: 'literal', value: 'Hello' },
        responseMode: 'markdown',
      }).success,
    ).toBe(false);
  });

  it('validates GroundedLlmDraftSchema strictly and rejects fabricated metadata, contradictions, and oversized values', () => {
    expect(
      GroundedLlmDraftSchema.parse({
        status: 'ANSWERED',
        answer: 'Restart the relay.',
        citations: [{ sourceId: 'source-1' }, { sourceId: 'source-2' }],
      }),
    ).toBeDefined();

    expect(
      GroundedLlmDraftSchema.parse({
        status: 'INSUFFICIENT_EVIDENCE',
        answer: 'Not enough evidence.',
        citations: [],
      }),
    ).toBeDefined();

    const invalidCases: unknown[] = [
      // ANSWERED without citations
      { status: 'ANSWERED', answer: 'No citations.', citations: [] },
      // Contradictory INSUFFICIENT_EVIDENCE with citations
      { status: 'INSUFFICIENT_EVIDENCE', answer: 'Nope.', citations: [{ sourceId: 'source-1' }] },
      // Fabricated citation metadata
      {
        status: 'ANSWERED',
        answer: 'Answer.',
        citations: [{ sourceId: 'source-1', documentId: 'doc-evil' }],
      },
      // Extra top-level metadata
      {
        status: 'ANSWERED',
        answer: 'Answer.',
        citations: [{ sourceId: 'source-1' }],
        sources: [],
      },
      // Bad sourceId formats
      { status: 'ANSWERED', answer: 'Answer.', citations: [{ sourceId: 'S1' }] },
      { status: 'ANSWERED', answer: 'Answer.', citations: [{ sourceId: 'source-0' }] },
      { status: 'ANSWERED', answer: 'Answer.', citations: [{ sourceId: 'source-01' }] },
      // Blank and null-byte answers
      { status: 'INSUFFICIENT_EVIDENCE', answer: '   ', citations: [] },
      { status: 'INSUFFICIENT_EVIDENCE', answer: 'bad\0answer', citations: [] },
      // Oversized answer
      {
        status: 'INSUFFICIENT_EVIDENCE',
        answer: 'a'.repeat(GROUNDED_ANSWER_MAX_LENGTH + 1),
        citations: [],
      },
      // Too many citations
      {
        status: 'ANSWERED',
        answer: 'Many.',
        citations: Array.from({ length: GROUNDED_MAX_CITATIONS + 1 }, (_, i) => ({
          sourceId: `source-${i + 1}`,
        })),
      },
    ];

    for (const candidate of invalidCases) {
      expect(GroundedLlmDraftSchema.safeParse(candidate).success).toBe(false);
    }
  });

  it('validates GroundedAnswerResultSchema, GroundedLlmNodeOutputSchema, and preserves LlmInvocationResultSchema', () => {
    const cit1 = {
      sourceId: 'source-1',
      documentId: 'doc-1',
      chunkId: 'chunk-1',
      documentDisplayName: 'Runbook',
      pageNumber: 2,
      chunkIndex: 0,
    };

    const validGrounded = GroundedAnswerResultSchema.parse({
      answer: 'Restart the relay.',
      status: 'ANSWERED',
      insufficientEvidence: false,
      citations: [cit1],
      sources: [cit1],
    });
    expect(validGrounded.citations).toHaveLength(1);

    // Duplicate citations rejected
    expect(
      GroundedAnswerResultSchema.safeParse({
        answer: 'Dup.',
        status: 'ANSWERED',
        insufficientEvidence: false,
        citations: [cit1, cit1],
        sources: [cit1, cit1],
      }).success,
    ).toBe(false);

    // Mismatched sources rejected
    expect(
      GroundedAnswerResultSchema.safeParse({
        answer: 'Mismatch.',
        status: 'ANSWERED',
        insufficientEvidence: false,
        citations: [cit1],
        sources: [],
      }).success,
    ).toBe(false);

    // Contradictory insufficientEvidence flag rejected
    expect(
      GroundedAnswerResultSchema.safeParse({
        answer: 'Contradiction.',
        status: 'INSUFFICIENT_EVIDENCE',
        insufficientEvidence: false,
        citations: [],
        sources: [],
      }).success,
    ).toBe(false);

    // GroundedLlmNodeOutputSchema extends LlmInvocationResultSchema cleanly
    const nodeOutput = GroundedLlmNodeOutputSchema.parse({
      text: 'Restart the relay.',
      provider: 'gemini',
      model: 'gemini-test',
      grounded: validGrounded,
    });
    expect(nodeOutput.grounded.status).toBe('ANSWERED');

    // Legacy LlmInvocationResultSchema remains unchanged (rejects extra grounded field)
    expect(
      LlmInvocationResultSchema.safeParse({
        text: 'Legacy text',
        provider: 'gemini',
        model: 'gemini-test',
      }).success,
    ).toBe(true);
    expect(LlmInvocationResultSchema.safeParse(nodeOutput).success).toBe(false);
  });
});
