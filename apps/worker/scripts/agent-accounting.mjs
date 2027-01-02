/* global performance, AbortController */
import { VerificationQuota } from '../dist/agent/quota.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { GoogleGenAI } from '@google/genai';
import { GeminiAgentProvider } from '../dist/agent/provider.js';
import { GeminiEmbeddingProvider } from '../dist/llm/gemini-embedding-provider.js';

const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);

// Standard paid text rates per million tokens. Do not price a partial breakdown,
// assume free-tier availability, or equate a runner reservation with usage.
function usage(response, model) {
  const u = response.usageMetadata ?? {};
  const input = count(u.promptTokenCount ?? response.embeddings?.[0]?.statistics?.tokenCount);
  const tokens = count(u.totalTokenCount ?? (response.embeddings ? input : null));
  const cached = count(u.cachedContentTokenCount);
  const thoughts = count(u.thoughtsTokenCount);
  const output = count(u.candidatesTokenCount);
  let estimatedUsd = null;
  if (tokens > 0 && input !== null && input === tokens && model === 'gemini-embedding-2') {
    estimatedUsd = (input * 0.2) / 1e6;
  }
  if (
    model === 'gemini-3.8-flash' &&
    tokens > 0 &&
    input !== null &&
    (cached ?? 0) <= input &&
    output !== null &&
    input + output + (thoughts ?? 0) === tokens
  ) {
    estimatedUsd =
      ((input - (cached ?? 0)) * 1.5 + (cached ?? 0) * 0.15 + (tokens - input) * 7.5) / 1e6;
  }
  return { tokens, input, cached, output, thoughts, estimatedUsd };
}

// Used only by the isolated one-run CLI. Scope the single permitted fetch to
// its SDK invocation so a delayed retry cannot consume a later call's budget.
export function createProbe({ apiKey, model, limits, rpm }) {
  const quota = new VerificationQuota(rpm);
  const diagnostics = [];
  let dispatchDeadline;
  async function beforeDispatch(kind, signal, deadline, query) {
    if (halted) deny();
    if (kind === 'query' && queries.has(query.trim())) return;
    await quota.wait(kind, signal, deadline);
    dispatchDeadline = deadline.getTime();
  }
  const transport = globalThis.fetch;
  const context = new AsyncLocalStorage();
  const embeddingCall = new AsyncLocalStorage();
  const requests = [];
  const remaining = {
    document: 2,
    query: limits.searches,
    plan: limits.turns,
    final: limits.generations,
  };
  const queries = new Map();
  let halted = false;
  let blocked = 0,
    queryCacheHits = 0;
  function deny() {
    blocked++;
    throw new Error('Unexpected provider dispatch');
  }
  globalThis.fetch = async (url, options) => {
    const call = context.getStore();
    if (
      halted ||
      !call ||
      call.closed ||
      call.sent ||
      url !== call.url ||
      options?.method !== 'POST'
    )
      deny();
    if (options.signal?.aborted || call.signal.aborted || Date.now() >= call.expires) deny();
    quota.record(call.row.kind);
    call.sent = true;
    requests.push(call.row);
    const response = await transport(url, { ...options, redirect: 'error' });
    call.row.http = response.status;
    if (!response.ok) halted = true;
    return response;
  };
  function close() {
    halted = true;
    globalThis.fetch = transport;
    queries.clear();
  }

  async function invoke(kind, params, send, timeoutMs) {
    if (halted || remaining[kind]-- <= 0) deny();
    const method =
      kind === 'query' || kind === 'document' ? 'batchEmbedContents' : 'generateContent';
    const url =
      'https://generativelanguage.googleapis.com/v1/models/' + params.model + ':' + method;
    const row = { kind, timeoutMs, http: null, tokens: null, estimatedUsd: null };
    const call = {
      url,
      row,
      sent: false,
      closed: false,
      signal: params.config.abortSignal,
      expires: Math.min(dispatchDeadline ?? Infinity, Date.now() + timeoutMs),
    };
    const start = performance.now();
    try {
      const response = await context.run(call, send);
      if (!call.sent) deny();
      Object.assign(row, usage(response, params.model));
      return response;
    } catch (error) {
      halted = true;
      throw error;
    } finally {
      call.closed = true;
      row.elapsedMs = Math.round(performance.now() - start);
      row.aborted = params.config.abortSignal.aborted;
    }
  }
  function report() {
    const sum = (key) =>
      requests.length && requests.every((r) => r[key] !== null)
        ? requests.reduce((n, r) => n + r[key], 0)
        : null;
    return {
      model,
      diagnostics,
      waits: quota.waits,
      dispatches: requests.length,
      blocked,
      queryCacheHits,
      requests,
      reportedTokens: sum('tokens'),
      estimatedUsd: sum('estimatedUsd'),
    };
  }
  try {
    const sdk = new GoogleGenAI({ apiKey: apiKey.trim() });
    const agent = new GeminiAgentProvider({
      apiKey,
      model,
      onDiagnostic(event) {
        diagnostics.push(event);
        halted = true;
      },
      generateContent(params) {
        return invoke(
          params.config.tools ? 'plan' : 'final',
          params,
          () => sdk.models.generateContent(params),
          params.config.httpOptions.timeout,
        );
      },
    });
    const embedding = new GeminiEmbeddingProvider({
      apiKey,
      clientFactory: () => ({
        models: {
          embedContent(params) {
            const { kind, timeoutMs } = embeddingCall.getStore();
            return invoke(kind, params, () => sdk.models.embedContent(params), timeoutMs);
          },
        },
      }),
    });
    const embeddings = {
      model: embedding.model,
      dimensions: embedding.dimensions,
      async embedDocumentChunks(items, opts) {
        const end = new Date(Date.now() + Math.min(opts?.timeoutMs ?? 15000, 15000));
        await beforeDispatch('document', opts?.signal ?? new AbortController().signal, end);
        const timeoutMs = Math.min(opts?.timeoutMs ?? 15000, 15000);
        if (timeoutMs <= 0) deny();
        return embeddingCall.run({ kind: 'document', timeoutMs }, () =>
          embedding.embedDocumentChunks(items, { ...opts, timeoutMs }),
        );
      },
      async embedQuery(query, opts) {
        opts?.signal?.throwIfAborted();
        const key = query.trim();
        if (queries.has(key)) {
          queryCacheHits++;
          return queries.get(key);
        }
        const timeoutMs = Math.min(opts?.timeoutMs ?? 15000, 15000);
        const vector = await embeddingCall.run({ kind: 'query', timeoutMs }, () =>
          embedding.embedQuery(query, { ...opts, timeoutMs }),
        );
        queries.set(key, vector);
        return vector;
      },
    };
    return { model: agent, embeddings, report, close, beforeDispatch };
  } catch (error) {
    close();
    throw error;
  }
}

// Heuristic markers only. Never echo candidate text, tool arguments or private reasoning.
export function reviewComparison(content) {
  // Attribute each marker to the preceding paper name within a bounded span.
  const sections = content.split(/(?=\b(?:sable|juniper)\b)/i);
  const context = (paper) =>
    sections
      .filter((part) => paper.test(part))
      .map((part) => part.slice(0, 500))
      .join('\n');
  const sable = context(/^sable\b/i);
  const juniper = context(/^juniper\b/i);
  return {
    sableMethod: /paired|fixed[- ]order/i.test(sable),
    juniperMethod: /cross[- ]?over/i.test(juniper),
    oppositeDirections:
      /recall/i.test(content) &&
      /increas|improv|rose|gain/i.test(sable) &&
      /decreas|declin|fell|drop|reduc/i.test(juniper),
    distinctMetrics: /latency|timing/i.test(sable) && /memory/i.test(juniper),
    recallFigures: /\b80\s*%/.test(sable) && /\b57\.5\s*%/.test(juniper),
  };
}
