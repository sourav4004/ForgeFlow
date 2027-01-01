import { describe, expect, it } from 'vitest';
import { parseAgentAction } from '@flowforge/contracts';
import { fingerprint, handleFor, verifyAnswer, checkpoint, type Hit } from '../src/agent/tools.js';
import { nextBudget, chargeTokens } from '../src/agent/budget.js';
import { createHash } from 'node:crypto';
const limits = {
  actions: 6,
  searches: 3,
  rewrites: 1,
  turns: 7,
  tokens: 16000,
  generations: 1,
  seconds: 90,
};
const usage = {
  actions: 0,
  searches: 0,
  rewrites: 0,
  turns: 0,
  tokens: 0,
  generations: 0,
  embeddings: 0,
};
const search = parseAgentAction({
  name: 'workspace_search',
  args: { query: '  Foo   Bar', documentIds: ['b', 'a'], corrective: true },
});
describe('agent controls', () => {
  it('normalizes query, filters and ignored metadata', () => {
    expect(fingerprint(search, ['a', 'b'])).toEqual(
      fingerprint(
        parseAgentAction({
          name: 'workspace_search',
          args: { query: 'foo bar', topic: 'bypass', documentIds: ['a', 'b'] },
        }),
        ['a', 'b'],
      ),
    );
  });
  it('binds handles to the run', () =>
    expect(handleFor('first', 'chunk')).not.toEqual(handleFor('other', 'chunk')));
  it.each(['actions', 'searches', 'rewrites', 'turns', 'generations', 'tokens'] as const)(
    'enforces %s after recovery',
    (key) => {
      const prior = { ...usage, searches: 1, [key]: limits[key] };
      expect(() =>
        nextBudget(
          prior,
          limits,
          key === 'generations' ? 'FINAL' : key === 'turns' || key === 'tokens' ? 'PLAN' : search,
          100,
        ),
      ).toThrow();
    },
  );
  it('reserves generation and reconciles actual usage', () => {
    expect(() => nextBudget({ ...usage, tokens: 13000 }, limits, 'PLAN', 10)).toThrow();
    expect(chargeTokens(1100, 1000, 300)).toBe(400);
    expect(chargeTokens(1100, 1000, null)).toBe(1100);
  });
  it('charges a corrective embedding and action together', () =>
    expect(nextBudget({ ...usage, searches: 1 }, limits, search, 0)).toMatchObject({
      actions: 1,
      searches: 2,
      rewrites: 1,
      embeddings: 1,
    }));
});
const hits: Hit[] = ['a', 'b'].map((id, i) => ({
  handle: handleFor('test', id),
  query: 'q',
  iteration: 1,
  topic: 'method',
  chunk: {
    documentId: id,
    documentDisplayName: id,
    originalFilename: id + '.md',
    chunkId: id,
    content: id,
    contentHash: createHash('sha256').update(id).digest('hex'),
    mimeType: 'text/markdown',
    chunkIndex: i,
    pageNumber: null,
    startOffset: 0,
    endOffset: 1,
    heading: null,
    similarity: 1,
    distance: 0,
  },
}));
const draft = (ids: string[]) =>
  JSON.stringify({
    answer: 'Both',
    status: 'ANSWERED',
    citations: ids.map((sourceId) => ({ sourceId })),
  });
it('verifies comparison scope and only cites included passages', () => {
  const rag = checkpoint(hits, 'test');
  expect(() => verifyAnswer(draft(['source-1']), rag, ['a', 'b'])).toThrow();
  expect(() => verifyAnswer(draft(['source-1', 'source-3']), rag, ['a', 'b'])).toThrow();
  expect(verifyAnswer(draft(['source-1', 'source-2']), rag, ['a', 'b']).citations).toHaveLength(2);
});

it('rejects an inline source outside the verified list', () => {
  expect(() =>
    verifyAnswer(
      draft(['source-1']).replace('Both', 'See [source-2]'),
      checkpoint(hits, 'test'),
      [],
    ),
  ).toThrow();
});
it('prioritizes one source per selected paper before overflow', async () => {
  const { prioritize } = await import('../src/agent/tools.js');
  const extra = { ...hits[0]!, handle: 'another' };
  expect(prioritize([hits[0]!, extra, hits[1]!]).map((h) => h.chunk.documentId)).toEqual([
    'a',
    'b',
    'a',
  ]);
});
