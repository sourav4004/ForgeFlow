import {
  LLM_DEFAULT_MAX_TOKENS,
  WorkflowGraphSchema,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
  type WorkflowNodeConfig,
  type WorkflowNodePosition,
} from '@flowforge/contracts';
import {
  validateWorkflowPublishReadiness,
  type WorkflowPublishReadinessAdvisory,
  type WorkflowPublishReadinessBlockingIssue,
} from '@flowforge/workflow-core';

export const PHASE_3C_NODE_TYPES = ['INPUT', 'TRANSFORM', 'LLM', 'OUTPUT'] as const;
export type Phase3CNodeType = (typeof PHASE_3C_NODE_TYPES)[number];

export interface ConnectNodesResult {
  readonly graph: WorkflowGraph;
  readonly edgeId?: string;
  readonly error?: string;
}

export interface DraftValidationSummary {
  readonly isNullDraft: boolean;
  readonly structurallyValid: boolean;
  readonly structuralMessages: readonly string[];
  readonly publishReady: boolean;
  readonly blockingIssues: readonly WorkflowPublishReadinessBlockingIssue[];
  readonly advisories: readonly WorkflowPublishReadinessAdvisory[];
  readonly topologicalNodeIds: readonly string[];
  readonly phase3ALinearCompatible: boolean;
}

export function createDefaultNodeConfig(type: Phase3CNodeType): WorkflowNodeConfig {
  switch (type) {
    case 'INPUT':
      return {
        fields: [{ name: 'inputValue', type: 'string', required: true }],
      };
    case 'TRANSFORM':
      return {
        rules: [
          {
            operation: 'json_set',
            targetKey: 'transformed',
            value: {
              type: 'reference',
              reference: { source: 'input', field: 'inputValue', path: [] },
            },
          },
        ],
      };
    case 'LLM':
      return {
        provider: 'gemini',
        prompt: {
          type: 'reference',
          reference: { source: 'input', field: 'prompt', path: [] },
        },
        maxTokens: LLM_DEFAULT_MAX_TOKENS,
      };
    case 'OUTPUT':
      return {
        payloadMapping: {
          result: {
            type: 'literal',
            value: 'ok',
          },
        },
      };
  }
}

export function generateUniqueNodeId(graph: WorkflowGraph, type: Phase3CNodeType): string {
  const prefix = type.toLowerCase();
  const existingIds = new Set(graph.nodes.map((node) => node.id));
  let index = 1;
  while (existingIds.has(`${prefix}-${index}`)) {
    index += 1;
  }
  return `${prefix}-${index}`;
}

export function generateUniqueEdgeId(graph: WorkflowGraph): string {
  const existingIds = new Set(graph.edges.map((edge) => edge.id));
  let index = 1;
  while (existingIds.has(`edge-${index}`)) {
    index += 1;
  }
  return `edge-${index}`;
}

export function addNodeToGraph(
  graph: WorkflowGraph,
  type: Phase3CNodeType,
  position?: WorkflowNodePosition,
): { readonly graph: WorkflowGraph; readonly node: WorkflowNode } {
  const nodeId = generateUniqueNodeId(graph, type);
  const count = graph.nodes.length;
  const resolvedPosition: WorkflowNodePosition = position ?? {
    x: 56 + (count % 3) * 280,
    y: 64 + Math.floor(count / 3) * 165,
  };

  const node: WorkflowNode = {
    id: nodeId,
    type,
    position: {
      x: Math.round(resolvedPosition.x),
      y: Math.round(resolvedPosition.y),
    },
    config: createDefaultNodeConfig(type),
  };

  return {
    node,
    graph: {
      nodes: [...graph.nodes, node],
      edges: [...graph.edges],
    },
  };
}

export function removeNodeFromGraph(graph: WorkflowGraph, nodeId: string): WorkflowGraph {
  return {
    nodes: graph.nodes.filter((node) => node.id !== nodeId),
    edges: graph.edges.filter((edge) => edge.source !== nodeId && edge.target !== nodeId),
  };
}

export function updateNodePositionInGraph(
  graph: WorkflowGraph,
  nodeId: string,
  position: WorkflowNodePosition,
): WorkflowGraph {
  const nextX = Math.max(0, Math.round(position.x));
  const nextY = Math.max(0, Math.round(position.y));
  return {
    nodes: graph.nodes.map((node) =>
      node.id === nodeId ? { ...node, position: { x: nextX, y: nextY } } : node,
    ),
    edges: graph.edges,
  };
}

export function updateNodeConfigInGraph(
  graph: WorkflowGraph,
  nodeId: string,
  nextConfig: WorkflowNodeConfig,
): WorkflowGraph {
  return {
    nodes: graph.nodes.map((node) => (node.id === nodeId ? { ...node, config: nextConfig } : node)),
    edges: graph.edges,
  };
}

export function connectNodesInGraph(
  graph: WorkflowGraph,
  sourceId: string,
  targetId: string,
): ConnectNodesResult {
  if (sourceId === targetId) {
    return { graph, error: 'A node cannot connect to itself.' };
  }

  const sourceNode = graph.nodes.find((node) => node.id === sourceId);
  const targetNode = graph.nodes.find((node) => node.id === targetId);
  if (!sourceNode || !targetNode) {
    return { graph, error: 'Both source and target nodes must exist in the draft graph.' };
  }

  if (sourceNode.type === 'OUTPUT') {
    return { graph, error: 'OUTPUT nodes cannot have outgoing edges.' };
  }

  if (targetNode.type === 'INPUT') {
    return { graph, error: 'INPUT nodes cannot accept incoming edges.' };
  }

  const duplicate = graph.edges.some(
    (edge) => edge.source === sourceId && edge.target === targetId,
  );
  if (duplicate) {
    return { graph, error: `Edge ${sourceId} -> ${targetId} already exists.` };
  }

  const edgeId = generateUniqueEdgeId(graph);
  const nextEdge: WorkflowEdge = {
    id: edgeId,
    source: sourceId,
    target: targetId,
  };

  return {
    edgeId,
    graph: {
      nodes: [...graph.nodes],
      edges: [...graph.edges, nextEdge],
    },
  };
}

export function removeEdgeFromGraph(graph: WorkflowGraph, edgeId: string): WorkflowGraph {
  return {
    nodes: [...graph.nodes],
    edges: graph.edges.filter((edge) => edge.id !== edgeId),
  };
}

/**
 * Evaluates structural WorkflowGraphSchema validity, static Phase 2B publish-readiness,
 * and Phase 3A deterministic linear runner compatibility (`INPUT -> TRANSFORM -> OUTPUT`).
 */
export function analyzeDraftValidation(graph: WorkflowGraph | null): DraftValidationSummary {
  if (graph === null) {
    return {
      isNullDraft: true,
      structurallyValid: true,
      structuralMessages: [],
      publishReady: false,
      blockingIssues: [],
      advisories: [],
      topologicalNodeIds: [],
      phase3ALinearCompatible: false,
    };
  }

  const parsed = WorkflowGraphSchema.safeParse(graph);
  if (!parsed.success) {
    return {
      isNullDraft: false,
      structurallyValid: false,
      structuralMessages: parsed.error.issues.map((issue) =>
        issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
      ),
      publishReady: false,
      blockingIssues: [],
      advisories: [],
      topologicalNodeIds: [],
      phase3ALinearCompatible: false,
    };
  }

  const readiness = validateWorkflowPublishReadiness(parsed.data);
  if (readiness.status === 'blocked') {
    return {
      isNullDraft: false,
      structurallyValid: true,
      structuralMessages: [],
      publishReady: false,
      blockingIssues: readiness.blockingIssues,
      advisories: [],
      topologicalNodeIds: [],
      phase3ALinearCompatible: false,
    };
  }

  const nodesById = new Map(parsed.data.nodes.map((node) => [node.id, node] as const));
  const topo = readiness.topologicalNodeIds;
  const shape = topo.map((id) => nodesById.get(id)?.type ?? '');
  const supportedLinearShapes: readonly (readonly string[])[] = [
    ['INPUT', 'TRANSFORM', 'OUTPUT'],
    ['INPUT', 'LLM', 'OUTPUT'],
    ['INPUT', 'TRANSFORM', 'LLM', 'OUTPUT'],
  ];
  const matchesShape = supportedLinearShapes.some(
    (expected) => expected.length === shape.length && expected.every((t, i) => shape[i] === t),
  );
  const hasLinearEdges =
    matchesShape &&
    parsed.data.edges.length === topo.length - 1 &&
    topo.slice(0, -1).every((srcId, i) => {
      const targetId = topo[i + 1];
      return (
        targetId !== undefined &&
        parsed.data.edges.some(
          (e) => e.source === srcId && e.target === targetId && !e.conditionOutcome,
        )
      );
    });
  const phase3ALinearCompatible = hasLinearEdges;

  return {
    isNullDraft: false,
    structurallyValid: true,
    structuralMessages: [],
    publishReady: true,
    blockingIssues: [],
    advisories: readiness.advisories,
    topologicalNodeIds: readiness.topologicalNodeIds,
    phase3ALinearCompatible,
  };
}
