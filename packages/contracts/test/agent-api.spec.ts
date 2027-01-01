import { describe, it, expect } from 'vitest';
import {
  CreateAgentRunRequestSchema,
  CreateConversationRequestSchema,
  readAgentLimits,
  readAgentMode,
  AgentCitationSchema,
} from '../src/index.js';

describe('research admission', () => {
  const request = { question: '  Compare\nthese? ', documentIds: ['b', 'a'] };
  it('trims the question and preserves the selected order', () => {
    expect(CreateAgentRunRequestSchema.parse(request)).toEqual({
      ...request,
      question: 'Compare\nthese?',
    });
    expect(CreateConversationRequestSchema.parse({ title: '  Test ' })).toEqual({ title: 'Test' });
  });
  it.each([
    { actorId: 'other' },
    { workspaceId: 'other' },
    { mode: 'demo' },
    { conversationId: '../other' },
    { question: ' ' },
    { question: 'a\0b' },
    { question: 'x'.repeat(2001) },
    { question: '\ud83d' },
    { documentIds: [] },
    { documentIds: ['a', 'a'] },
    { documentIds: ['1', '2', '3', '4', '5', '6'] },
  ])('rejects untrusted authority and invalid scope or content %#', (patch) => {
    expect(CreateAgentRunRequestSchema.safeParse({ ...request, ...patch }).success).toBe(false);
  });
  it('requires valid integrity metadata and rejects private fields', () => {
    const citation = {
      sourceId: 'source-1',
      documentId: 'doc',
      chunkId: 'chunk',
      documentDisplayName: 'Paper',
      pageNumber: null,
      chunkIndex: 0,
    };
    expect(AgentCitationSchema.safeParse(citation).success).toBe(false);
    const valid = { ...citation, contentHash: 'a'.repeat(64) };
    expect(AgentCitationSchema.parse(valid)).toEqual(valid);
    expect(AgentCitationSchema.safeParse({ ...valid, storageKey: 'private' }).success).toBe(false);
  });
  it('pins bounded defaults and accepts explicit zero-cost restrictions', () => {
    expect(readAgentLimits({})).toEqual({
      actions: 6,
      searches: 3,
      rewrites: 1,
      turns: 7,
      generations: 1,
      seconds: 90,
      tokens: 16000,
    });
    expect(
      readAgentLimits({ FLOWFORGE_AGENT_MAX_ACTIONS: '0', FLOWFORGE_AGENT_MAX_SECONDS: '15' }),
    ).toMatchObject({ actions: 0, seconds: 15 });
    for (const value of ['-1', '', '1.2', '7', '1e0']) {
      expect(() => readAgentLimits({ FLOWFORGE_AGENT_MAX_ACTIONS: value })).toThrow();
    }
  });
  it('disallows demo mode in production and rejects typos', () => {
    expect(readAgentMode({})).toBe('gemini');
    expect(readAgentMode({ FLOWFORGE_AGENT_MODE: 'demo' })).toBe('demo');
    expect(() => readAgentMode({ FLOWFORGE_AGENT_MODE: 'demo', NODE_ENV: 'production' })).toThrow();
    expect(() => readAgentMode({ FLOWFORGE_AGENT_MODE: 'typo' })).toThrow();
  });
});
