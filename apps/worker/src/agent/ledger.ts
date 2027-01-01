import { randomUUID } from 'node:crypto';
import { AgentLimitsSchema, type AgentAction, type AgentLimits } from '@flowforge/contracts';
import { type PrismaClient, type Prisma, type AgentRun, type AgentStep } from '@flowforge/database';
import { AgentStop, nextBudget, chargeTokens } from './budget.js';
import { authorize } from './tools.js';

const leaseMs = 15000;
const json = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value));
const duration = (step: AgentStep) => Math.max(0, Date.now() - step.createdAt.getTime());
const release = { leaseOwner: null, leaseToken: null, leaseExpiresAt: null };
export class LostLease extends Error {}
type Request = 'PLAN' | 'FINAL' | Exclude<AgentAction, { name: 'finish' }>;
export class RunLedger {
  readonly limits: AgentLimits;
  private cursor = 0;
  private constructor(
    readonly db: PrismaClient,
    readonly run: AgentRun,
    private readonly steps: AgentStep[],
    readonly token: string,
  ) {
    this.limits = AgentLimitsSchema.parse(run.limits);
  }
  static async claim(db: PrismaClient, id: string, workerId: string, model: string) {
    const token = randomUUID();
    return db.$transaction(async (tx) => {
      const claimed = await tx.agentRun.updateMany({
        where: {
          id,
          OR: [{ status: 'PENDING' }, { status: 'RUNNING', leaseExpiresAt: { lte: new Date() } }],
          cancelledAt: null,
        },
        data: {
          status: 'RUNNING',
          leaseToken: token,
          leaseOwner: workerId,
          leaseExpiresAt: new Date(Date.now() + leaseMs),
        },
      });
      if (!claimed.count) return null;
      const run = await tx.agentRun.findUniqueOrThrow({ where: { id } });
      if (run.model === null) await tx.agentRun.update({ where: { id }, data: { model } });
      const steps = await tx.agentStep.findMany({
        where: { runId: id },
        orderBy: { ordinal: 'asc' },
      });
      return new RunLedger(db, run, steps, token);
    });
  }
  private fence() {
    return {
      id: this.run.id,
      status: 'RUNNING',
      leaseToken: this.token,
      cancelledAt: null,
      leaseExpiresAt: { gt: new Date() },
    };
  }
  async renew() {
    const updated = await this.db.agentRun.updateMany({
      where: this.fence(),
      data: { leaseExpiresAt: new Date(Date.now() + leaseMs) },
    });
    if (!updated.count) throw new LostLease();
  }
  private async write<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) {
    return this.db.$transaction(async (tx) => {
      const updated = await tx.agentRun.updateMany({
        where: { ...this.fence(), deadline: { gt: new Date() } },
        data: { leaseExpiresAt: new Date(Date.now() + leaseMs) },
      });
      if (!updated.count) throw new LostLease();
      return fn(tx);
    });
  }
  async assertActive() {
    if (this.run.deadline.getTime() <= Date.now()) throw new AgentStop('DEADLINE');
    await authorize(this.db, this.run);
    const live = await this.db.agentRun.findFirst({ where: this.fence(), select: { id: true } });
    if (!live) throw new LostLease();
  }
  get uncertain() {
    return this.steps.some((s) => s.providerState === 'REQUEST_STARTED');
  }
  get nextStep() {
    return this.steps[this.cursor];
  }
  get replaying() {
    return this.steps.length > this.cursor;
  }
  async begin(request: Request, fingerprint: string, summary: string, reserve = 0) {
    const kind = typeof request === 'string' ? request : 'TOOL';
    const toolName = typeof request === 'string' ? null : request.name;
    const external = kind !== 'TOOL' || toolName === 'workspace_search';
    const previous = this.steps[this.cursor++];
    if (previous) {
      if (
        previous.ordinal !== this.cursor ||
        previous.kind !== kind ||
        previous.toolName !== toolName ||
        previous.fingerprint !== fingerprint
      )
        throw new AgentStop('CHECKPOINT_MISMATCH');
      if (previous.providerState === 'REQUEST_STARTED') throw new AgentStop('OUTCOME_UNKNOWN');
      if (
        external &&
        previous.providerState !== 'RESPONSE_STORED' &&
        previous.providerState !== 'COMPLETED'
      )
        throw new AgentStop('CHECKPOINT_MISMATCH');
      return { step: previous, fresh: false };
    }
    const usage = nextBudget(this.run, this.limits, request, reserve);
    const step = await this.write(async (tx) => {
      await tx.agentRun.update({ where: { id: this.run.id }, data: usage });
      return tx.agentStep.create({
        data: {
          runId: this.run.id,
          ordinal: this.cursor,
          kind,
          toolName,
          summary,
          fingerprint,
          tokens: reserve,
          status: 'RUNNING',
          providerState: external ? 'REQUEST_STARTED' : null,
        },
      });
    });
    Object.assign(this.run, usage);
    this.steps.push(step);
    return { step, fresh: true };
  }
  async store(step: AgentStep, value: unknown, reported: number | null) {
    const total = chargeTokens(this.run.tokens, step.tokens, reported);
    const charged = total - this.run.tokens + step.tokens;
    await this.write(async (tx) => {
      await tx.agentStep.update({
        where: { id: step.id },
        data: { providerState: 'RESPONSE_STORED', result: json(value), tokens: charged },
      });
      await tx.agentRun.update({ where: { id: this.run.id }, data: { tokens: total } });
    });
    step.result = json(value) as Prisma.JsonValue;
    step.providerState = 'RESPONSE_STORED';
    this.run.tokens = total;
    if (total > this.limits.tokens) throw new AgentStop('TOKEN_LIMIT');
  }
  async complete(step: AgentStep, tool?: { hits: unknown; count: number }) {
    if (step.status === 'COMPLETED') return;
    await this.write((tx) =>
      tx.agentStep.update({
        where: { id: step.id },
        data: {
          status: 'COMPLETED',
          durationMs: duration(step),
          providerState: step.providerState ? 'COMPLETED' : null,
          ...(tool
            ? {
                evidence: json(tool.hits),
                resultCount: tool.count,
                result: json({ count: tool.count }),
              }
            : {}),
        },
      }),
    );
  }
  async publish(content: string, citations: unknown, stopReason: string) {
    if (this.replaying) throw new AgentStop('CHECKPOINT_MISMATCH');
    await this.assertActive();
    await this.write(async (tx) => {
      const { conversationId, id } = this.run;
      const message = await tx.message.create({
        data: { conversationId, role: 'ASSISTANT', content, citations: json(citations) },
      });
      await tx.conversation.update({
        where: { id: conversationId },
        data: { updatedAt: new Date() },
      });
      await tx.agentRun.update({
        where: { id },
        data: {
          ...release,
          status: 'COMPLETED',
          stopReason,
          completedAt: new Date(),
          finalMessageId: message.id,
        },
      });
    });
  }
  async fail(reason: string, reported: number | null = null) {
    const active = this.steps.find((s) => s.providerState === 'REQUEST_STARTED');
    const total = active ? chargeTokens(this.run.tokens, active.tokens, reported) : this.run.tokens;
    const unknown = reason === 'OUTCOME_UNKNOWN';
    await this.db.$transaction(async (tx) => {
      const result = await tx.agentRun.updateMany({
        where: this.fence(),
        data: {
          ...release,
          tokens: total,
          status: unknown ? 'OUTCOME_UNKNOWN' : 'FAILED',
          stopReason: reason,
          completedAt: new Date(),
        },
      });
      if (result.count)
        await tx.agentStep.updateMany({
          where: { runId: this.run.id, status: 'RUNNING' },
          data: {
            status: 'FAILED',
            ...(active
              ? {
                  providerState: unknown ? 'OUTCOME_UNKNOWN' : 'FAILED',
                  tokens: total - this.run.tokens + active.tokens,
                }
              : {}),
          },
        });
    });
  }
}
