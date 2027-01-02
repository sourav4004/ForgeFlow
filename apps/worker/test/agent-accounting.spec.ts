import { afterEach, expect, it, vi } from 'vitest';
import { agentTools, GROUNDED_ANSWER_JSON_SCHEMA, readAgentLimits } from '@flowforge/contracts';

const script = '../scripts/agent-accounting.mjs';
const { createProbe, reviewComparison } = await import(script);
const base = { question: 'private test question', history: [], documents: [], comparison: true };
const plan = {
  ...base,
  observations: [],
  declarations: [
    { name: 'finish', description: 'Finish', parametersJsonSchema: { type: 'object' } },
  ],
};
const signal = new AbortController().signal;
const config = { model: 'gemini-3.8-flash', apiKey: 'fake-only', limits: readAgentLimits({}) };
function vector() {
  return Response.json({
    embeddings: [{ values: Array(768).fill(1) }],
    usageMetadata: { promptTokenCount: 20, totalTokenCount: 20 },
  });
}
afterEach(() => vi.unstubAllGlobals());

it.each([429, 503, 504])(
  'the installed SDK makes two embedding POSTs and just one failed plan on %i',
  async (status) => {
    const paths: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      paths.push([init.method, new URL(url).pathname, init.redirect].join(' '));
      return paths.length <= 2
        ? vector()
        : Response.json({ error: { code: status, message: 'private error' } }, { status });
    });
    const probe = createProbe(config);
    try {
      expect(paths).toEqual([]);
      for (const title of ['Sable', 'Juniper'])
        await probe.embeddings.embedDocumentChunks([{ title, content: 'private' }], {
          timeoutMs: 15000,
        });
      await expect(
        probe.model.plan(plan, signal, new Date(Date.now() + 90000)),
      ).rejects.toMatchObject({
        classification: status === 429 ? 'confirmed_failure' : 'ambiguous_outcome',
      });
      expect(paths).toEqual([
        'POST /v1/models/gemini-embedding-2:batchEmbedContents error',
        'POST /v1/models/gemini-embedding-2:batchEmbedContents error',
        'POST /v1/models/gemini-3.8-flash:generateContent error',
      ]);
      expect(probe.report()).toMatchObject({
        dispatches: 3,
        blocked: 0,
        estimatedUsd: null,
        reportedTokens: null,
        requests: [
          { kind: 'document', http: 200, timeoutMs: 15000, tokens: 20 },
          { kind: 'document', http: 200, timeoutMs: 15000, tokens: 20 },
          {
            kind: 'plan',
            http: status,
            timeoutMs: 45000,
            elapsedMs: expect.any(Number),
            tokens: null,
          },
        ],
      });
      expect(JSON.stringify(probe.report())).not.toMatch(/private|fake-only/);
      await expect(probe.model.plan(plan, signal, new Date(Date.now() + 90000))).rejects.toThrow();
      expect(probe.report()).toMatchObject({ blocked: 1, dispatches: 3 });
    } finally {
      probe.close();
    }
  },
);

it.each(['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'])(
  'serializes real declarations, signed search results and separate JSON generation for %s',
  async (model) => {
    const declarations = Object.values(agentTools).map((tool) => tool.declaration);
    const input = { ...plan, session: {}, declarations };
    const call = { name: 'workspace_search', id: 's1', args: { query: 'synonym expansion' } };
    const output = { passages: [{ excerpt: 'Recall rose to 80%.' }] };
    const answer = JSON.stringify({
      status: 'ANSWERED',
      answer: 'Recall rose to 80%.',
      citations: [{ sourceId: 'source-1' }],
    });
    const parts = [
      { functionCall: call, thoughtSignature: 'c2ln' },
      { functionCall: { name: 'finish', args: { sufficient: true } } },
      { text: answer },
    ];
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      expect(new URL(url).pathname).toBe('/v1/models/' + model + ':generateContent');
      expect(new Headers(init.headers).get('x-server-timeout')).toBe('45');
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({
        candidates: [{ content: { role: 'model', parts: [parts.shift()] }, finishReason: 'STOP' }],
      });
    });
    const probe = createProbe({ ...config, model });
    try {
      const { decision } = await probe.model.plan(input, signal);
      expect(decision).toMatchObject(call);
      const next = await probe.model.plan(
        { ...input, observations: [{ decision, output }] },
        signal,
      );
      expect(next.decision).toMatchObject({ name: 'finish', args: { sufficient: true } });
      const result = await probe.model.final(
        {
          ...base,
          sources: [
            {
              sourceId: 'source-1',
              documentId: 'a',
              name: 'Sable',
              pageNumber: null,
              text: 'Recall rose to 80%.',
            },
          ],
        },
        signal,
      );
      expect(result.text).toBe(answer);
      expect(bodies).toHaveLength(3);
      expect(bodies[0]).toMatchObject({
        tools: [{ functionDeclarations: declarations }],
        toolConfig: { functionCallingConfig: { mode: 'ANY' } },
        generationConfig: {
          maxOutputTokens: 768,
          thinkingConfig: { thinkingLevel: 'LOW', includeThoughts: false },
        },
      });
      expect(bodies[1]).toMatchObject({
        contents: [
          { role: 'user' },
          { role: 'model', parts: [{ functionCall: call, thoughtSignature: 'c2ln' }] },
          {
            role: 'user',
            parts: [{ functionResponse: { name: call.name, id: call.id, response: { output } } }],
          },
        ],
      });
      expect(bodies[2]).not.toHaveProperty('tools');
      expect(bodies[2]).toMatchObject({
        generationConfig: {
          maxOutputTokens: 1536,
          responseMimeType: 'application/json',
          responseJsonSchema: GROUNDED_ANSWER_JSON_SCHEMA,
        },
      });
    } finally {
      probe.close();
    }
  },
);

it('charges cached input and thinking separately and reuses only successful identical queries', async () => {
  vi.stubGlobal('fetch', async (url: string) =>
    url.endsWith(':batchEmbedContents')
      ? vector()
      : Response.json({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: JSON.stringify({
                      status: 'ANSWERED',
                      answer: 'private',
                      citations: [{ sourceId: 'source-1' }],
                    }),
                  },
                ],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 100,
            cachedContentTokenCount: 10,
            candidatesTokenCount: 4,
            thoughtsTokenCount: 2,
            totalTokenCount: 106,
          },
        }),
  );
  const probe = createProbe(config);
  try {
    await probe.embeddings.embedQuery('test', { timeoutMs: 3210 });
    await probe.embeddings.embedQuery(' test ', { timeoutMs: 15000 });
    await expect(
      probe.embeddings.embedQuery('test', { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    await probe.model.final({ ...base, sources: [] }, signal, new Date(Date.now() + 8000));
    const report = probe.report();
    expect(report).toMatchObject({
      dispatches: 2,
      queryCacheHits: 1,
      reportedTokens: 126,
      requests: [
        { kind: 'query', timeoutMs: 3210 },
        { kind: 'final', http: 200 },
      ],
    });
    expect(report.requests[1].timeoutMs).toBeLessThanOrEqual(8000);
    expect(report.estimatedUsd).toBeCloseTo(0.0001855, 9);
    expect(JSON.stringify(report)).not.toContain('private');
  } finally {
    probe.close();
  }
});

it('reports successful planning and generation without inferring prices for other models', async () => {
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const part = JSON.parse(String(init.body)).tools
      ? { functionCall: { name: 'finish', args: { sufficient: true } } }
      : {
          text: JSON.stringify({
            status: 'ANSWERED',
            answer: 'private',
            citations: [{ sourceId: 'source-1' }],
          }),
        };
    return Response.json({
      candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 5, totalTokenCount: 30 },
    });
  });
  const probe = createProbe({ ...config, model: 'gemini-other' });
  try {
    const deadline = new Date(Date.now() + 90000);
    expect((await probe.model.plan(plan, signal, deadline)).decision.name).toBe('finish');
    expect((await probe.model.final({ ...base, sources: [] }, signal, deadline)).text).toBe(
      JSON.stringify({
        status: 'ANSWERED',
        answer: 'private',
        citations: [{ sourceId: 'source-1' }],
      }),
    );
    expect(probe.report()).toMatchObject({
      dispatches: 2,
      blocked: 0,
      reportedTokens: 60,
      estimatedUsd: null,
      requests: [
        { kind: 'plan', http: 200 },
        { kind: 'final', http: 200 },
      ],
    });
  } finally {
    probe.close();
  }
});

it('denies background calls and excess dispatches, and restores the original transport', async () => {
  const transport = async () => vector();
  vi.stubGlobal('fetch', transport);
  const probe = createProbe(config);
  try {
    await expect(fetch('https://example.invalid')).rejects.toThrow();
    for (const q of ['a', 'b', 'c']) await probe.embeddings.embedQuery(q);
    await expect(probe.embeddings.embedQuery('d')).rejects.toThrow();
    expect(probe.report()).toMatchObject({ dispatches: 3, blocked: 2 });
  } finally {
    probe.close();
  }
  expect(globalThis.fetch).toBe(transport);
});

it('reviews only synthetic comparison markers without echoing output', () => {
  const review = reviewComparison(
    'Sable paired replay increased Recall@5 to 80%, latency 84 ms. Juniper randomized crossover decreased Recall@5 to 57.5%, memory 96 MiB. private',
  );
  expect(review).toMatchObject({
    sableMethod: true,
    juniperMethod: true,
    oppositeDirections: true,
    distinctMetrics: true,
  });
  expect(reviewComparison('Sable and Juniper agreed.')).toMatchObject({
    oppositeDirections: false,
    distinctMetrics: false,
  });
  expect(JSON.stringify(review)).not.toContain('private');
  expect(
    reviewComparison(
      'Juniper paired replay increased Recall@5 to 80%, latency 84 ms. Sable crossover decreased Recall@5 to 57.5%, memory 96 MiB.',
    ),
  ).toMatchObject({
    sableMethod: false,
    juniperMethod: false,
    oppositeDirections: false,
    distinctMetrics: false,
    recallFigures: false,
  });
});
