import { setTimeout as pause } from 'node:timers/promises';
import {
  agentTools,
  parseAgentAction,
  GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE,
  type AgentAction,
} from '@flowforge/contracts';
import { type PrismaClient } from '@flowforge/database';
import type { EmbeddingProvider } from '../llm/gemini-embedding-provider.js';
import { isTransientDatabaseError } from '../runtime/rag-node-executor.js';
import { AgentStop } from './budget.js';
import { RunLedger, LostLease } from './ledger.js';
import {
  isUncertainAgentError,
  type AgentProvider,
  type PlanInput,
  type BaseInput,
  type FinalInput,
} from './provider.js';
import {
  authorize,
  ResearchTools,
  prioritize,
  digest,
  fingerprint,
  verifyAnswer,
  type Hit,
} from './tools.js';

const declarations = Object.values(agentTools).map((tool) => tool.declaration);
const names = {
  document_list: 'Listing selected papers',
  workspace_search: 'Searching selected papers',
  read_passage: 'Reading a passage',
};
function bound(text: string, n: number) {
  return Array.from(text).slice(0, n).join('');
}
function parseDecision(value: unknown) {
  try {
    return parseAgentAction(value);
  } catch {
    throw new AgentStop('INVALID_DECISION');
  }
}
async function safeRead<T>(fn: () => Promise<T>, signal: AbortSignal) {
  try {
    return await fn();
  } catch (error) {
    if (!isTransientDatabaseError(error)) throw error;
    await pause(150, undefined, { signal });
    return fn();
  }
}
function buildFinal(base: BaseInput, hits: Hit[]): FinalInput {
  return {
    ...base,
    sources: hits.map(({ chunk }, i) => ({
      sourceId: 'source-' + (i + 1),
      name: chunk.documentDisplayName,
      documentId: chunk.documentId,
      text: chunk.content,
      pageNumber: chunk.pageNumber,
    })),
  };
}

export class AgentRunner {
  constructor(
    private readonly db: PrismaClient,
    private readonly workerId: string,
    private readonly provider: AgentProvider | null,
    private readonly embedding: EmbeddingProvider | null,
    private readonly beforeDispatch?: (
      kind: 'plan' | 'query' | 'final',
      signal: AbortSignal,
      deadline: Date,
      query?: string,
    ) => Promise<void>,
  ) {}
  async run(id: string): Promise<void> {
    const log = await RunLedger.claim(
      this.db,
      id,
      this.workerId,
      this.provider?.model ?? 'unconfigured',
    );
    if (!log) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(Math.max(0, log.run.deadline.getTime() - Date.now())),
    ]);
    let polling = false;
    const heartbeat = setInterval(() => {
      if (polling) return;
      polling = true;
      void log
        .renew()
        .catch(() => controller.abort())
        .finally(() => {
          polling = false;
        });
    }, 750);
    try {
      if (log.uncertain) throw new AgentStop('OUTCOME_UNKNOWN');
      if (!this.provider || !this.embedding || log.run.mode !== this.provider.mode)
        throw new AgentStop('PROVIDER_UNAVAILABLE');
      if (
        (log.run.model && log.run.model !== this.provider.model) ||
        log.run.promptVersion !== 'v1'
      )
        throw new AgentStop('CONFIGURATION_CHANGED');
      if (log.run.tokens > log.limits.tokens) throw new AgentStop('TOKEN_LIMIT');
      await this.execute(log, this.provider, this.embedding, signal);
    } catch (error) {
      // Never publish a late result after cancellation or after another worker took ownership.
      if (controller.signal.aborted) return;
      const reason =
        log.uncertain && isUncertainAgentError(error)
          ? 'OUTCOME_UNKNOWN'
          : signal.aborted || log.run.deadline.getTime() <= Date.now()
            ? 'DEADLINE'
            : error instanceof AgentStop
              ? error.reason
              : log.uncertain
                ? 'PROVIDER_ERROR'
                : 'VERIFICATION_FAILED';
      if (!(error instanceof LostLease) || reason === 'DEADLINE' || reason === 'OUTCOME_UNKNOWN')
        await log.fail(
          reason,
          error instanceof Error &&
            'reportedTokens' in error &&
            typeof error.reportedTokens === 'number'
            ? error.reportedTokens
            : null,
        );
    } finally {
      clearInterval(heartbeat);
    }
  }
  private async execute(
    log: RunLedger,
    provider: AgentProvider,
    embedding: EmbeddingProvider,
    signal: AbortSignal,
  ) {
    const { run, limits } = log;
    await log.assertActive();
    // Wait before REQUEST_STARTED. Cancellation here cannot leave an ambiguous invocation.
    const schedule = async (kind: 'plan' | 'query' | 'final', query?: string) => {
      if (!this.beforeDispatch || log.replaying) return;
      await this.beforeDispatch(kind, signal, run.deadline, query);
      await log.assertActive();
      signal.throwIfAborted();
    };
    const documents = await authorize(this.db, run);
    const input = await this.db.message.findFirstOrThrow({
      where: { id: run.inputMessageId, conversationId: run.conversationId, role: 'USER' },
    });
    const prior = await this.db.agentRun.findMany({
      where: {
        workspaceId: run.workspaceId,
        actorId: run.actorId,
        conversationId: run.conversationId,
        status: 'COMPLETED',
        createdAt: { lt: run.createdAt },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 3,
      select: {
        documentIds: true,
        inputMessage: { select: { content: true } },
        finalMessage: { select: { content: true } },
      },
    });
    // Keep the owner's earlier questions for follow-ups. Never carry answers across a narrower or changed document selection.
    const history = prior.reverse().flatMap((m) => {
      const pair = [{ role: 'USER', content: bound(m.inputMessage.content, 400) }];
      if (m.finalMessage && m.documentIds.every((id) => run.documentIds.includes(id)))
        pair.push({ role: 'ASSISTANT', content: bound(m.finalMessage.content, 400) });
      return pair;
    });
    const question = input.content;
    const comparison = documents.length > 1;
    const base: BaseInput = { documents, comparison, question, history };
    const tools = new ResearchTools(this.db, run, embedding.model, signal);
    const seen = new Set<string>();
    const searchedScopes = new Set<string>();
    const observations: PlanInput['observations'] = [];
    const session = {};
    const insufficient = (reason: string) =>
      log.publish(GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE, [], reason);
    let searches = 0;
    let finish = 'ACTION_LIMIT';
    for (let turn = 0; turn < limits.turns; turn++) {
      await log.assertActive();
      signal.throwIfAborted();
      if (observations.length >= limits.actions) {
        finish = 'ACTION_LIMIT';
        break;
      }
      if (log.nextStep?.kind === 'FINAL') {
        finish = 'TOKEN_LIMIT';
        break;
      }
      const plan: PlanInput = { ...base, declarations, observations, session };
      let request = plan;
      let reserve = provider.estimate(request);
      const candidates = prioritize([...tools.evidence.values()]);
      const representatives = candidates.slice(
        0,
        new Set(candidates.map((h) => h.chunk.documentId)).size,
      );
      const remaining = limits.tokens - run.tokens;
      const availableForPlan =
        remaining - Math.max(3000, provider.estimate(buildFinal(base, representatives)));
      // Keep the previous admission boundary when only the smaller envelope fits.
      if (!log.replaying && provider.mode === 'gemini' && reserve > availableForPlan) {
        request = { ...plan, outputAllowance: 384 };
        reserve = provider.estimate(request);
      }
      if (!log.replaying && reserve > availableForPlan) {
        finish = 'TOKEN_LIMIT';
        break;
      }
      await schedule('plan');
      const { step, fresh } = await log.begin(
        'PLAN',
        digest(JSON.stringify({ ...plan, session: undefined })),
        'Assessing the evidence',
        reserve,
      );
      if (fresh) {
        await log.assertActive();
        signal.throwIfAborted();
        const { decision, tokens } = await provider.plan(request, signal, run.deadline, remaining);
        await log.store(step, decision, tokens);
      }
      const action: AgentAction = parseDecision(step.result);
      await log.complete(step);
      if (action.name === 'finish') {
        if (!action.args.sufficient) return insufficient('INSUFFICIENT_EVIDENCE');
        finish = 'ANSWERED';
        break;
      }
      tools.validate(action);
      const key = fingerprint(action, run.documentIds);
      if (seen.has(key)) throw new AgentStop('REPEATED_ACTION');
      seen.add(key);
      // Count revisiting a selection as a rewrite regardless of the model's flag.
      // Keep the original decision intact for signed function response history.
      let charged = action;
      if (action.name === 'workspace_search') {
        searches++;
        const scope = JSON.stringify([...(action.args.documentIds ?? run.documentIds)].sort());
        if (searchedScopes.has(scope))
          charged = { ...action, args: { ...action.args, corrective: true } };
        searchedScopes.add(scope);
      }
      if (action.name === 'workspace_search') await schedule('query', action.args.query);
      const record = await log.begin(
        charged,
        key,
        charged.name === 'workspace_search' && charged.args.corrective
          ? 'Refining the search'
          : names[action.name],
      );
      if (action.name === 'workspace_search' && record.fresh) {
        await log.assertActive();
        signal.throwIfAborted();
        const timeoutMs = Math.min(15_000, run.deadline.getTime() - Date.now());
        if (timeoutMs <= 0) throw new AgentStop('DEADLINE');
        const vector = await embedding.embedQuery(action.args.query, { signal, timeoutMs });
        await log.store(record.step, vector, null);
      }
      const stored = record.step.status === 'COMPLETED';
      const vector = record.step.result;
      const output = await safeRead(
        () =>
          tools.execute(
            action,
            searches,
            Array.isArray(vector) ? (vector as number[]) : undefined,
            stored ? record.step.evidence : undefined,
          ),
        signal,
      );
      await log.complete(record.step, output);
      observations.push({ decision: action, output: output.result });
      finish = 'TURN_LIMIT';
    }
    const hits = prioritize([...tools.evidence.values()]);
    if (!hits.length) return insufficient(finish === 'ANSWERED' ? 'INSUFFICIENT_EVIDENCE' : finish);
    if (!limits.generations) return insufficient('GENERATION_LIMIT');
    // Keep a prefix so labels are stable even when the context has to shrink.
    const last = log.nextStep;
    const available = limits.tokens - run.tokens + (last?.tokens ?? 0);
    while (
      hits.length &&
      (hits.reduce((n, h) => n + h.chunk.content.length, 0) > 12000 ||
        provider.estimate(buildFinal(base, hits)) > available)
    )
      hits.pop();
    if (!hits.length) return insufficient('TOKEN_LIMIT');
    const required = comparison ? run.documentIds : [];
    if (required.some((id) => !hits.some((h) => h.chunk.documentId === id)))
      return insufficient('INSUFFICIENT_COVERAGE');
    await log.assertActive();
    await schedule('final');
    const rag = await tools.verify(hits);
    const final = buildFinal(base, hits);
    const record = await log.begin(
      'FINAL',
      digest(JSON.stringify(final)),
      'Checking citations and writing the answer',
      provider.estimate(final),
    );
    if (record.fresh) {
      await log.assertActive();
      signal.throwIfAborted();
      const { text, tokens } = await provider.final(final, signal, run.deadline, available);
      await log.store(record.step, text, tokens);
    }
    if (typeof record.step.result !== 'string') throw new AgentStop('INVALID_ANSWER');
    const answer = verifyAnswer(record.step.result, rag, required);
    await tools.verify(hits);
    await log.complete(record.step);
    if (answer.insufficientEvidence) return insufficient('INSUFFICIENT_EVIDENCE');
    await log.publish(answer.answer, answer.citations, finish);
  }
}
