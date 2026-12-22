import { describe, expect, it } from 'vitest';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  formatSupportedRuntimeShapes,
  LINEAR_RUNTIME_PROFILE,
  validateWorkflowPublishReadiness,
  validateWorkflowRuntimeCompatibility,
} from '../src/index.js';

function makeInputTransformOutput(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [{ name: 'count', type: 'number', required: true }] },
      },
      {
        id: 'tx-1',
        type: 'TRANSFORM',
        position: { x: 200, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'doubled',
              operator: 'multiply',
              left: { type: 'reference', reference: { source: 'input', field: 'count', path: [] } },
              right: { type: 'literal', value: 2 },
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 400, y: 0 },
        config: {
          payloadMapping: {
            doubled: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-1', path: ['doubled'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'tx-1' },
      { id: 'e2', source: 'tx-1', target: 'output-1' },
    ],
  };
}

function makeInputLlmOutput(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [{ name: 'prompt', type: 'string', required: true }] },
      },
      {
        id: 'llm-1',
        type: 'LLM',
        position: { x: 200, y: 0 },
        config: {
          provider: 'gemini',
          prompt: { type: 'reference', reference: { source: 'input', field: 'prompt', path: [] } },
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 400, y: 0 },
        config: {
          payloadMapping: {
            text: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'llm-1', path: ['text'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'llm-1' },
      { id: 'e2', source: 'llm-1', target: 'output-1' },
    ],
  };
}

function makeInputTransformLlmOutput(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [{ name: 'topic', type: 'string', required: true }] },
      },
      {
        id: 'tx-1',
        type: 'TRANSFORM',
        position: { x: 180, y: 0 },
        config: {
          rules: [
            {
              operation: 'template_string',
              targetKey: 'prompt',
              segments: [
                { type: 'text', text: 'Summarize: ' },
                { type: 'reference', reference: { source: 'input', field: 'topic', path: [] } },
              ],
            },
          ],
        },
      },
      {
        id: 'llm-1',
        type: 'LLM',
        position: { x: 360, y: 0 },
        config: {
          provider: 'gemini',
          prompt: {
            type: 'reference',
            reference: { source: 'node_output', nodeId: 'tx-1', path: ['prompt'] },
          },
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 540, y: 0 },
        config: {
          payloadMapping: {
            summary: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'llm-1', path: ['text'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'tx-1' },
      { id: 'e2', source: 'tx-1', target: 'llm-1' },
      { id: 'e3', source: 'llm-1', target: 'output-1' },
    ],
  };
}

function makeDoubleTransformGraph(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [{ name: 'n', type: 'number', required: true }] },
      },
      {
        id: 'tx-1',
        type: 'TRANSFORM',
        position: { x: 180, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'plusOne',
              operator: 'add',
              left: { type: 'reference', reference: { source: 'input', field: 'n', path: [] } },
              right: { type: 'literal', value: 1 },
            },
          ],
        },
      },
      {
        id: 'tx-2',
        type: 'TRANSFORM',
        position: { x: 360, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'doubled',
              operator: 'multiply',
              left: {
                type: 'reference',
                reference: { source: 'node_output', nodeId: 'tx-1', path: ['plusOne'] },
              },
              right: { type: 'literal', value: 2 },
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 540, y: 0 },
        config: {
          payloadMapping: {
            doubled: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-2', path: ['doubled'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'tx-1' },
      { id: 'e2', source: 'tx-1', target: 'tx-2' },
      { id: 'e3', source: 'tx-2', target: 'output-1' },
    ],
  };
}

describe('@flowforge/workflow-core - validateWorkflowRuntimeCompatibility', () => {
  it('accepts all three supported linear execution shapes deterministically', () => {
    expect(formatSupportedRuntimeShapes()).toBe(
      'INPUT -> TRANSFORM -> OUTPUT, INPUT -> LLM -> OUTPUT, INPUT -> TRANSFORM -> LLM -> OUTPUT',
    );

    const r1 = validateWorkflowRuntimeCompatibility(makeInputTransformOutput());
    expect(r1).toMatchObject({
      status: 'compatible',
      runtimeProfile: LINEAR_RUNTIME_PROFILE,
      shape: ['INPUT', 'TRANSFORM', 'OUTPUT'],
      topologicalNodeIds: ['input-1', 'tx-1', 'output-1'],
      issues: [],
    });

    const r2 = validateWorkflowRuntimeCompatibility(makeInputLlmOutput());
    expect(r2).toMatchObject({
      status: 'compatible',
      shape: ['INPUT', 'LLM', 'OUTPUT'],
      topologicalNodeIds: ['input-1', 'llm-1', 'output-1'],
    });

    const r3 = validateWorkflowRuntimeCompatibility(makeInputTransformLlmOutput());
    expect(r3).toMatchObject({
      status: 'compatible',
      shape: ['INPUT', 'TRANSFORM', 'LLM', 'OUTPUT'],
      topologicalNodeIds: ['input-1', 'tx-1', 'llm-1', 'output-1'],
    });
  });

  it('rejects publish-ready INPUT -> TRANSFORM -> TRANSFORM -> OUTPUT as unsupported_runtime', () => {
    const graph = makeDoubleTransformGraph();
    const readiness = validateWorkflowPublishReadiness(graph);
    expect(readiness.status).not.toBe('blocked');

    const compatibility = validateWorkflowRuntimeCompatibility(graph);
    expect(compatibility.status).toBe('incompatible');
    if (compatibility.status === 'incompatible') {
      expect(compatibility.failureKind).toBe('unsupported_runtime');
      expect(compatibility.shape).toEqual(['INPUT', 'TRANSFORM', 'TRANSFORM', 'OUTPUT']);
      expect(compatibility.issues.some((i) => i.code === 'UNSUPPORTED_WORKFLOW_SHAPE')).toBe(true);
    }
  });

  it('rejects publish-ready graphs with CONDITION, APPROVAL, and MCP_TOOL nodes', () => {
    const conditionGraph: WorkflowGraph = {
      nodes: [
        {
          id: 'input-1',
          type: 'INPUT',
          position: { x: 0, y: 0 },
          config: { fields: [{ name: 'score', type: 'number', required: true }] },
        },
        {
          id: 'cond-1',
          type: 'CONDITION',
          position: { x: 200, y: 0 },
          config: {
            left: { type: 'reference', reference: { source: 'input', field: 'score', path: [] } },
            operator: 'greater_than',
            right: { type: 'literal', value: 5 },
          },
        },
        {
          id: 'out-true',
          type: 'OUTPUT',
          position: { x: 400, y: -80 },
          config: { payloadMapping: { ok: { type: 'literal', value: true } } },
        },
        {
          id: 'out-false',
          type: 'OUTPUT',
          position: { x: 400, y: 80 },
          config: { payloadMapping: { ok: { type: 'literal', value: false } } },
        },
      ],
      edges: [
        { id: 'e1', source: 'input-1', target: 'cond-1' },
        { id: 'e2', source: 'cond-1', target: 'out-true', conditionOutcome: 'TRUE' },
        { id: 'e3', source: 'cond-1', target: 'out-false', conditionOutcome: 'FALSE' },
      ],
    };
    expect(validateWorkflowPublishReadiness(conditionGraph).status).not.toBe('blocked');
    const condRes = validateWorkflowRuntimeCompatibility(conditionGraph);
    expect(condRes.status).toBe('incompatible');
    if (condRes.status === 'incompatible') {
      const codes = condRes.issues.map((i) => i.code);
      expect(codes).toContain('UNSUPPORTED_NODE_TYPE');
      expect(codes).toContain('UNSUPPORTED_CONDITIONAL_EDGE');
      expect(codes).toContain('UNSUPPORTED_BRANCHING');
    }

    const approvalGraph: WorkflowGraph = {
      nodes: [
        {
          id: 'input-1',
          type: 'INPUT',
          position: { x: 0, y: 0 },
          config: { fields: [{ name: 'msg', type: 'string', required: true }] },
        },
        {
          id: 'app-1',
          type: 'APPROVAL',
          position: { x: 200, y: 0 },
          config: {
            title: 'Approve Action',
            description: 'Authorize outbound operation.',
            policy: { roles: ['OWNER'] },
            timeoutMinutes: 60,
            timeoutAction: 'EXPIRE',
          },
        },
        {
          id: 'out-1',
          type: 'OUTPUT',
          position: { x: 400, y: 0 },
          config: { payloadMapping: { done: { type: 'literal', value: true } } },
        },
      ],
      edges: [
        { id: 'e1', source: 'input-1', target: 'app-1' },
        { id: 'e2', source: 'app-1', target: 'out-1' },
      ],
    };
    expect(validateWorkflowPublishReadiness(approvalGraph).status).not.toBe('blocked');
    const appRes = validateWorkflowRuntimeCompatibility(approvalGraph);
    expect(appRes.status).toBe('incompatible');
    if (appRes.status === 'incompatible') {
      expect(
        appRes.issues.some((i) => i.code === 'UNSUPPORTED_NODE_TYPE' && i.nodeType === 'APPROVAL'),
      ).toBe(true);
    }

    const mcpGraph: WorkflowGraph = {
      nodes: [
        {
          id: 'input-1',
          type: 'INPUT',
          position: { x: 0, y: 0 },
          config: { fields: [{ name: 'repo', type: 'string', required: true }] },
        },
        {
          id: 'mcp-1',
          type: 'MCP_TOOL',
          position: { x: 200, y: 0 },
          config: {
            integrationRef: 'github',
            toolName: 'list_prs',
            arguments: {
              repo: { type: 'reference', reference: { source: 'input', field: 'repo', path: [] } },
            },
          },
        },
        {
          id: 'out-1',
          type: 'OUTPUT',
          position: { x: 400, y: 0 },
          config: { payloadMapping: { done: { type: 'literal', value: true } } },
        },
      ],
      edges: [
        { id: 'e1', source: 'input-1', target: 'mcp-1' },
        { id: 'e2', source: 'mcp-1', target: 'out-1' },
      ],
    };
    expect(validateWorkflowPublishReadiness(mcpGraph).status).not.toBe('blocked');
    const mcpRes = validateWorkflowRuntimeCompatibility(mcpGraph);
    expect(mcpRes.status).toBe('incompatible');
    if (mcpRes.status === 'incompatible') {
      expect(
        mcpRes.issues.some((i) => i.code === 'UNSUPPORTED_NODE_TYPE' && i.nodeType === 'MCP_TOOL'),
      ).toBe(true);
    }
  });

  it('rejects branching and joins on supported node types', () => {
    const branchJoinGraph: WorkflowGraph = {
      nodes: [
        {
          id: 'input-1',
          type: 'INPUT',
          position: { x: 0, y: 0 },
          config: { fields: [{ name: 'x', type: 'number', required: true }] },
        },
        {
          id: 'tx-a',
          type: 'TRANSFORM',
          position: { x: 200, y: -60 },
          config: {
            rules: [
              {
                operation: 'json_set',
                targetKey: 'a',
                value: { type: 'reference', reference: { source: 'input', field: 'x', path: [] } },
              },
            ],
          },
        },
        {
          id: 'tx-b',
          type: 'TRANSFORM',
          position: { x: 200, y: 60 },
          config: {
            rules: [
              {
                operation: 'json_set',
                targetKey: 'b',
                value: { type: 'reference', reference: { source: 'input', field: 'x', path: [] } },
              },
            ],
          },
        },
        {
          id: 'output-1',
          type: 'OUTPUT',
          position: { x: 420, y: 0 },
          config: { payloadMapping: { ok: { type: 'literal', value: true } } },
        },
      ],
      edges: [
        { id: 'e1', source: 'input-1', target: 'tx-a' },
        { id: 'e2', source: 'input-1', target: 'tx-b' },
        { id: 'e3', source: 'tx-a', target: 'output-1' },
        { id: 'e4', source: 'tx-b', target: 'output-1' },
      ],
    };
    const res = validateWorkflowRuntimeCompatibility(branchJoinGraph);
    expect(res.status).toBe('incompatible');
    if (res.status === 'incompatible') {
      expect(res.failureKind).toBe('unsupported_runtime');
      const codes = res.issues.map((i) => i.code);
      expect(codes).toContain('UNSUPPORTED_BRANCHING');
      expect(codes).toContain('UNSUPPORTED_JOIN');
    }
  });

  it('rejects invalid structures and missing data references as invalid_definition', () => {
    const invalidRes = validateWorkflowRuntimeCompatibility({ nodes: 'not-an-array' });
    expect(invalidRes.status).toBe('incompatible');
    if (invalidRes.status === 'incompatible') {
      expect(invalidRes.failureKind).toBe('invalid_definition');
      expect(invalidRes.issues[0]?.code).toBe('INVALID_STRUCTURE');
    }

    const danglingRefGraph: WorkflowGraph = {
      nodes: [
        {
          id: 'input-1',
          type: 'INPUT',
          position: { x: 0, y: 0 },
          config: { fields: [{ name: 'a', type: 'string', required: true }] },
        },
        {
          id: 'tx-1',
          type: 'TRANSFORM',
          position: { x: 200, y: 0 },
          config: {
            rules: [
              {
                operation: 'json_set',
                targetKey: 'out',
                value: {
                  type: 'reference',
                  reference: { source: 'input', field: 'missingField', path: [] },
                },
              },
            ],
          },
        },
        {
          id: 'output-1',
          type: 'OUTPUT',
          position: { x: 400, y: 0 },
          config: { payloadMapping: { ok: { type: 'literal', value: true } } },
        },
      ],
      edges: [
        { id: 'e1', source: 'input-1', target: 'tx-1' },
        { id: 'e2', source: 'tx-1', target: 'output-1' },
      ],
    };
    const missingRefRes = validateWorkflowRuntimeCompatibility(danglingRefGraph);
    expect(missingRefRes.status).toBe('incompatible');
    if (missingRefRes.status === 'incompatible') {
      expect(missingRefRes.failureKind).toBe('invalid_definition');
      expect(missingRefRes.issues.some((i) => i.code === 'MISSING_DATA_REFERENCE')).toBe(true);
    }
  });
});
