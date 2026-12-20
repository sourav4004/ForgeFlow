import {
  LLM_DEFAULT_MAX_TOKENS,
  WorkflowGraphSchema,
  type ContractJsonValue,
  type WorkflowGraph,
} from '@flowforge/contracts';

export function formatDateTime(isoString: string | null | undefined): string {
  if (!isoString) {
    return '—';
  }
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return isoString;
  }
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatShortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}...${id.slice(-4)}` : id;
}

export function formatJson(value: ContractJsonValue | null | undefined): string {
  if (value === undefined) {
    return '—';
  }
  return JSON.stringify(value, null, 2);
}

/**
 * Safely parses a persisted JSON draftGraph or published snapshot definition into WorkflowGraph.
 */
export function parseWorkflowGraphOrNull(raw: unknown): WorkflowGraph | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const parsed = WorkflowGraphSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Produces a valid starter linear workflow (`INPUT -> TRANSFORM -> OUTPUT`) matching Phase 2A/2B/3A contracts.
 */
export function buildStarterLinearWorkflowGraph(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 48, y: 150 },
        config: {
          fields: [
            { name: 'repository', type: 'string', required: true },
            { name: 'changedFiles', type: 'number', required: true },
          ],
        },
      },
      {
        id: 'transform-1',
        type: 'TRANSFORM',
        position: { x: 360, y: 150 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'weightedScore',
              operator: 'multiply',
              left: {
                type: 'reference',
                reference: { source: 'input', field: 'changedFiles', path: [] },
              },
              right: { type: 'literal', value: 2 },
            },
            {
              operation: 'template_string',
              targetKey: 'summary',
              segments: [
                { type: 'text', text: 'Workflow review for ' },
                {
                  type: 'reference',
                  reference: { source: 'input', field: 'repository', path: [] },
                },
              ],
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 680, y: 150 },
        config: {
          payloadMapping: {
            summary: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'transform-1', path: ['summary'] },
            },
            weightedScore: {
              type: 'reference',
              reference: {
                source: 'node_output',
                nodeId: 'transform-1',
                path: ['weightedScore'],
              },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'edge-1', source: 'input-1', target: 'transform-1' },
      { id: 'edge-2', source: 'transform-1', target: 'output-1' },
    ],
  };
}

/**
 * Produces a valid starter Gemini LLM workflow (`INPUT -> LLM -> OUTPUT`).
 * Model selection and API key remain strictly in the worker server-side environment.
 */
export function buildStarterLlmWorkflowGraph(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 48, y: 150 },
        config: {
          fields: [{ name: 'prompt', type: 'string', required: true }],
        },
      },
      {
        id: 'llm-1',
        type: 'LLM',
        position: { x: 360, y: 150 },
        config: {
          provider: 'gemini',
          prompt: {
            type: 'reference',
            reference: { source: 'input', field: 'prompt', path: [] },
          },
          maxTokens: LLM_DEFAULT_MAX_TOKENS,
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 680, y: 150 },
        config: {
          payloadMapping: {
            answer: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'llm-1', path: ['text'] },
            },
            llm: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'llm-1', path: [] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'edge-1', source: 'input-1', target: 'llm-1' },
      { id: 'edge-2', source: 'llm-1', target: 'output-1' },
    ],
  };
}
