import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { documents, questions, markdown } from '../src/evaluation/corpus.js';
import { rank, meanRank, score, summarize, latency } from '../src/evaluation/metrics.js';
import { chunkDocumentPages } from '../src/ingestion/document-chunker.js';

it('keeps passage labels resolvable after actual Markdown chunking and excludes foreign evidence', () => {
  const passages = new Map<string, string>();
  for (const doc of documents) {
    const chunks = chunkDocumentPages([{ pageNumber: null, text: markdown(doc) }], {
      documentId: doc.name,
    });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks).toHaveLength(doc.sections.length);
    if (!doc.foreign)
      for (const chunk of chunks) passages.set(doc.name + '.' + chunk.chunkIndex, chunk.content);
  }
  expect(documents.filter((doc) => !doc.foreign).length).toBeGreaterThanOrEqual(6);
  expect(documents.some((doc) => doc.foreign)).toBe(true);
  expect(new Set(questions.map((q) => q.question)).size).toBeGreaterThanOrEqual(40);
  expect(new Set(questions.map((q) => q.id)).size).toBe(questions.length);
  for (const q of questions) {
    expect(q.category === 'missing').toBe(!Object.keys(q.expected).length);
    if (q.followUp)
      expect(questions.slice(0, questions.indexOf(q)).some((prev) => prev.id === q.followUp)).toBe(
        true,
      );
    for (const [id, phrase] of Object.entries(q.expected)) {
      expect(q.scope).toContain(id.split('.')[0]);
      expect(passages.get(id)).toContain(phrase);
    }
  }
});

it('penalizes duplicate and sixth-place hits and excludes missing evidence from ranking', () => {
  expect(rank(['a', 'b'], ['x', 'a', 'a', 'y', 'z', 'b'])).toEqual({
    recallAt5: 0.5,
    precisionAt5: 0.2,
    mrr: 0.5,
  });
  expect(rank(['a'], [])).toEqual({ recallAt5: 0, precisionAt5: 0, mrr: 0 });
  expect(rank(['a'], ['b', 'c', 'd', 'e', 'f', 'a'])).toEqual({
    recallAt5: 0,
    precisionAt5: 0,
    mrr: 1 / 6,
  });
  expect(rank([], ['a'])).toBeNull();
  expect(meanRank([rank(['a'], ['a']), rank(['a', 'b'], []), null])).toEqual({
    answerable: 2,
    recallAt5: 0.5,
    precisionAt5: 0.1,
    mrr: 0.5,
  });
});

it('separates structurally valid citations from relevant ones and counts misses', () => {
  const label = { expected: { a: '75%', b: '76%' }, firstTool: 'document_list' };
  const actual = {
    abstained: false,
    cited: ['a', 'other', null],
    content: '75% and 76%',
    tools: ['workspace_search'],
  };
  const row = score(label, actual);
  expect(row.completed).toBe(false);
  expect(score(label, { ...actual, cited: ['a', 'b'], content: '75%' }).completed).toBe(false);
  const empty = score({ expected: {} }, { abstained: true, cited: [], content: '', tools: [] });
  expect(summarize([row, empty])).toMatchObject({
    citationValidity: 2 / 3,
    citationRelevance: 1 / 3,
    evidenceCoverage: 0.5,
    abstentionAccuracy: 1,
    taskCompletionRate: 0.5,
    toolSelectionAccuracy: 0,
  });
  expect(summarize([empty]).citationValidity).toBeNull();
  expect(score({ expected: {} }, actual).correct).toBe(false);
  expect(score(label, { ...actual, cited: ['a', 'b'] }).completed).toBe(true);
});

it('uses nearest-rank p95 without dropping slow samples from the mean', () => {
  expect(latency([...Array<number>(19).fill(5), 105])).toEqual({ meanMs: 10, p95Ms: 5 });
});

it.each([
  [['--live'], {}, 'mode'],
  [[], { FLOWFORGE_LIVE_AGENT: '1' }, 'mode'],
  [[], {}, 'disposable'],
  [
    [],
    { FLOWFORGE_DISPOSABLE_TEST: '1', FLOWFORGE_TEST_DATABASE_URL: 'postgresql://other' },
    'database',
  ],
] as const)('refuses unsafe corpus run %j %j', (args, env, reason) => {
  const script = fileURLToPath(new URL('../scripts/evaluate-corpus.mjs', import.meta.url));
  const proc = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { SYSTEMROOT: process.env.SYSTEMROOT, PATH: process.env.PATH, ...env },
    timeout: 5000,
  });
  expect(proc.status).toBe(1);
  expect(proc.stdout).toBe('');
  expect(proc.stderr.trim()).toBe('Corpus evaluation refused: ' + reason);
});
