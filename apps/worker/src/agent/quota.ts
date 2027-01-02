import { setTimeout as sleep } from 'node:timers/promises';
import { AgentStop } from './budget.js';

type Kind = 'plan' | 'final' | 'document' | 'query';
type Pool = 'model' | 'embedding';
const pool = (kind: Kind): Pool => (kind === 'plan' || kind === 'final' ? 'model' : 'embedding');

// Single sequential verification process. Only transport dispatches occupy slots.
export class VerificationQuota {
  private readonly sent: Record<Pool, number[]> = { model: [], embedding: [] };
  readonly waits: {
    kind: Kind;
    delayMs: number;
    outcome: 'waiting' | 'ready' | 'deadline' | 'cancelled';
  }[] = [];
  constructor(
    private readonly rpm = { model: 5, embedding: 100 },
    private readonly pause: (ms: number, signal: AbortSignal) => Promise<void> = (
      ms: number,
      signal: AbortSignal,
    ) => sleep(ms, undefined, { signal }),
  ) {
    for (const n of [rpm.model, rpm.embedding])
      if (!Number.isSafeInteger(n) || n < 1) throw new Error('Invalid request quota');
  }
  private delay(kind: Kind, now: number) {
    const times = this.sent[pool(kind)];
    while (times.length && times[0]! + 61000 <= now) times.shift();
    return times.length < this.rpm[pool(kind)] ? 0 : times[0]! + 61000 - now;
  }
  record(kind: Kind) {
    const now = Date.now();
    if (this.delay(kind, now)) throw new AgentStop('QUOTA_LIMIT');
    this.sent[pool(kind)].push(now);
  }
  async wait(kind: Kind, signal: AbortSignal, deadline: Date) {
    signal.throwIfAborted();
    const now = Date.now();
    const delayMs = this.delay(kind, now);
    if (!delayMs && now < deadline.getTime()) return;
    const event: VerificationQuota['waits'][number] = { kind, delayMs, outcome: 'waiting' };
    this.waits.push(event);
    if (now + delayMs < deadline.getTime()) {
      try {
        await this.pause(delayMs, signal);
        signal.throwIfAborted();
      } catch (error) {
        event.outcome = 'cancelled';
        throw error;
      }
      if (Date.now() < deadline.getTime()) {
        event.outcome = 'ready';
        return;
      }
    }
    event.outcome = 'deadline';
    throw new AgentStop('DEADLINE');
  }
}
