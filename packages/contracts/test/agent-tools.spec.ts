import { it, expect } from 'vitest';
import { agentTools, parseAgentAction } from '../src/agent-tools.js';
it.each([
  ['unknown', {}],
  ['workspace_search', { query: '  ' }],
  ['workspace_search', { query: 'q', topK: 6 }],
  ['workspace_search', { query: 'q', workspaceId: 'w' }],
  ['read_passage', { handle: '../../etc' }],
  ['document_list', { limit: 6 }],
  ['finish', { sufficient: true, answer: 'forged' }],
])('rejects invalid %s arguments', (name, args) => {
  expect(() => parseAgentAction({ name, args })).toThrow();
});
it('declares exactly three read-only tools and a structured decision', () => {
  expect(Object.keys(agentTools).sort()).toEqual([
    'document_list',
    'finish',
    'read_passage',
    'workspace_search',
  ]);
  expect(
    parseAgentAction({ name: 'workspace_search', args: { query: '  method ' } }).args,
  ).toMatchObject({ query: 'method', topK: 5 });
});
