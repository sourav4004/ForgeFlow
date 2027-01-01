import { describe, it, expect } from 'vitest';
import { readAgentLimits } from '@flowforge/contracts';
import {
  AgentRepository,
  AccessDeniedError,
  ValidationFailedError,
  type PrismaClient,
} from '../src/index.js';

const actor = { actorUserId: 'owner', workspaceId: 'test' };
const request = { question: 'What?', documentIds: ['a'] };
const config = { mode: 'demo' as const, limits: readAgentLimits({}) };
describe('agent repository authorization', () => {
  it('never lets an omitted identifier remove a query filter, especially during cancellation', async () => {
    const repo = new AgentRepository({} as PrismaClient);
    const missing = undefined as unknown as string;
    for (const operation of [
      () => repo.conversation(actor, missing, {}),
      () => repo.run(actor, missing),
      () => repo.steps(actor, missing, {}),
      () => repo.cancel(actor, missing),
      () => repo.passage(actor, missing, 'source-1'),
    ])
      await expect(operation()).rejects.toBeInstanceOf(ValidationFailedError);
  });
  it.each([null, { role: 'MEMBER' }])(
    'blocks unauthorized admission before writes %#',
    async (membership) => {
      const db = {
        workspaceMember: { findUnique: async () => membership },
        $transaction: async (fn: (client: unknown) => unknown) => fn(db),
      };
      const repo = new AgentRepository(db as unknown as PrismaClient);
      await expect(repo.admit(actor, request, 'example-1', config)).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
    },
  );
  it('rejects all reads and cancellation when membership is revoked', async () => {
    const db = {
      workspaceMember: { findUnique: async () => null },
      $transaction: async (fn: (client: unknown) => unknown) => fn(db),
    };
    const repo = new AgentRepository(db as unknown as PrismaClient);
    for (const operation of [
      () => repo.listConversations(actor, {}),
      () => repo.conversation(actor, 'id', {}),
      () => repo.run(actor, 'id'),
      () => repo.steps(actor, 'id', {}),
      () => repo.cancel(actor, 'id'),
      () => repo.passage(actor, 'id', 'source-1'),
      () => repo.createConversation(actor, { title: 'test' }),
    ])
      await expect(operation()).rejects.toBeInstanceOf(AccessDeniedError);
  });
});
