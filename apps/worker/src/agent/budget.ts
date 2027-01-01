import type { AgentAction, AgentLimits } from '@flowforge/contracts';

export class AgentStop extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
export interface Usage {
  actions: number;
  searches: number;
  embeddings: number;
  rewrites: number;
  generations: number;
  tokens: number;
  turns: number;
}
export function nextBudget(
  current: Usage,
  limits: AgentLimits,
  request: 'PLAN' | 'FINAL' | AgentAction,
  reserve: number,
): Usage {
  const { actions, searches, embeddings, rewrites, generations, tokens, turns } = current;
  const next = { actions, searches, embeddings, rewrites, generations, tokens, turns };
  if (typeof request === 'string') {
    if (!Number.isSafeInteger(reserve) || reserve < 1) throw new AgentStop('TOKEN_LIMIT');
    next.tokens += reserve;
    if (request === 'PLAN') {
      if (next.tokens + 3000 > limits.tokens) throw new AgentStop('TOKEN_LIMIT');
      next.turns++;
    } else next.generations++;
  } else {
    next.actions++;
    if (request.name === 'workspace_search') {
      if (request.args.corrective) {
        if (!searches) throw new AgentStop('INVALID_REWRITE');
        next.rewrites++;
      }
      next.searches++;
      next.embeddings++;
    }
  }
  for (const key of [
    'actions',
    'searches',
    'rewrites',
    'generations',
    'turns',
    'tokens',
  ] as const) {
    if (next[key] > limits[key]) throw new AgentStop(key.toUpperCase() + '_LIMIT');
  }
  return next;
}

export function chargeTokens(total: number, reserved: number, reported: number | null) {
  return (
    total -
    reserved +
    (reported !== null && Number.isSafeInteger(reported) && reported > 0 ? reported : reserved)
  );
}
