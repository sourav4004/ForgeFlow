import {
  WorkflowGraphSchema,
  type WorkflowGraph,
  type WorkflowNodeType,
} from '@flowforge/contracts';
import { validateWorkflowPublishReadiness } from './publish-readiness.js';

export const LINEAR_RUNTIME_PROFILE = 'linear-v1' as const;

export const SUPPORTED_LINEAR_RUNTIME_NODE_TYPES: readonly WorkflowNodeType[] = Object.freeze([
  'INPUT',
  'TRANSFORM',
  'LLM',
  'OUTPUT',
]);

const SUPPORTED_NODE_TYPE_SET: ReadonlySet<string> = new Set(SUPPORTED_LINEAR_RUNTIME_NODE_TYPES);

/**
 * Supported Phase 3D-B.1 execution runtime shapes.
 * Extensible in future DAG milestones without altering structural or publish-readiness validators.
 */
export const SUPPORTED_LINEAR_RUNTIME_SHAPES: readonly (readonly WorkflowNodeType[])[] =
  Object.freeze([
    Object.freeze(['INPUT', 'TRANSFORM', 'OUTPUT'] as const),
    Object.freeze(['INPUT', 'LLM', 'OUTPUT'] as const),
    Object.freeze(['INPUT', 'TRANSFORM', 'LLM', 'OUTPUT'] as const),
  ]);

export type WorkflowRuntimeCompatibilityIssueCode =
  | 'INVALID_STRUCTURE'
  | 'PUBLISH_BLOCKED'
  | 'MISSING_DATA_REFERENCE'
  | 'UNSUPPORTED_NODE_TYPE'
  | 'UNSUPPORTED_CONDITIONAL_EDGE'
  | 'UNSUPPORTED_BRANCHING'
  | 'UNSUPPORTED_JOIN'
  | 'UNSUPPORTED_WORKFLOW_SHAPE'
  | 'DISCONNECTED_OR_NON_LINEAR_EDGES';

export interface WorkflowRuntimeCompatibilityIssue {
  readonly code: WorkflowRuntimeCompatibilityIssueCode;
  readonly message: string;
  readonly path: readonly (string | number)[];
  readonly nodeId?: string;
  readonly nodeType?: string;
  readonly stage?: string;
  readonly detailCode?: string;
}

export interface WorkflowRuntimeCompatibleResult {
  readonly status: 'compatible';
  readonly runtimeProfile: typeof LINEAR_RUNTIME_PROFILE;
  readonly supportedShapes: readonly (readonly WorkflowNodeType[])[];
  readonly topologicalNodeIds: readonly string[];
  readonly shape: readonly WorkflowNodeType[];
  readonly issues: readonly [];
}

export interface WorkflowRuntimeIncompatibleResult {
  readonly status: 'incompatible';
  readonly runtimeProfile: typeof LINEAR_RUNTIME_PROFILE;
  readonly supportedShapes: readonly (readonly WorkflowNodeType[])[];
  readonly failureKind: 'invalid_definition' | 'unsupported_runtime';
  readonly shape: readonly WorkflowNodeType[];
  readonly issues: readonly WorkflowRuntimeCompatibilityIssue[];
}

export type WorkflowRuntimeCompatibilityResult =
  WorkflowRuntimeCompatibleResult | WorkflowRuntimeIncompatibleResult;

export function formatSupportedRuntimeShapes(
  shapes: readonly (readonly WorkflowNodeType[])[] = SUPPORTED_LINEAR_RUNTIME_SHAPES,
): string {
  return shapes.map((shape) => shape.join(' -> ')).join(', ');
}

/**
 * Deterministic, side-effect-free validator separating runtime execution compatibility
 * from structural schema validity (`WorkflowGraphSchema`) and publish readiness
 * (`validateWorkflowPublishReadiness`).
 *
 * A workflow can be structurally valid and publishable while returning `status: 'incompatible'`
 * until general DAG execution is introduced.
 */
export function validateWorkflowRuntimeCompatibility(
  definition: unknown,
): WorkflowRuntimeCompatibilityResult {
  const parsedGraph = WorkflowGraphSchema.safeParse(definition);
  if (!parsedGraph.success) {
    return {
      status: 'incompatible',
      runtimeProfile: LINEAR_RUNTIME_PROFILE,
      supportedShapes: SUPPORTED_LINEAR_RUNTIME_SHAPES,
      failureKind: 'invalid_definition',
      shape: [],
      issues: parsedGraph.error.issues.map((issue) => ({
        code: 'INVALID_STRUCTURE',
        message: issue.message,
        path: issue.path.filter(
          (segment): segment is string | number =>
            typeof segment === 'string' || typeof segment === 'number',
        ),
        stage: 'structure',
      })),
    };
  }

  const graph: WorkflowGraph = parsedGraph.data;
  const readiness = validateWorkflowPublishReadiness(graph);
  if (readiness.status === 'blocked') {
    return {
      status: 'incompatible',
      runtimeProfile: LINEAR_RUNTIME_PROFILE,
      supportedShapes: SUPPORTED_LINEAR_RUNTIME_SHAPES,
      failureKind: 'invalid_definition',
      shape: [],
      issues: readiness.blockingIssues.map((issue) => ({
        code:
          issue.stage === 'node_output_references' || issue.stage === 'input_references'
            ? 'MISSING_DATA_REFERENCE'
            : 'PUBLISH_BLOCKED',
        message: issue.message,
        path: issue.path,
        stage: issue.stage,
        detailCode: issue.code,
      })),
    };
  }

  const nodesById = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const orderedNodes = readiness.topologicalNodeIds
    .map((id) => nodesById.get(id))
    .filter((node): node is NonNullable<typeof node> => node !== undefined);

  if (orderedNodes.length !== graph.nodes.length) {
    return {
      status: 'incompatible',
      runtimeProfile: LINEAR_RUNTIME_PROFILE,
      supportedShapes: SUPPORTED_LINEAR_RUNTIME_SHAPES,
      failureKind: 'invalid_definition',
      shape: [],
      issues: [
        {
          code: 'PUBLISH_BLOCKED',
          message: 'Topological execution order does not match workflow nodes.',
          path: ['nodes'],
          stage: 'graph_analysis',
        },
      ],
    };
  }

  const observedShape: readonly WorkflowNodeType[] = orderedNodes.map((node) => node.type);
  const issues: WorkflowRuntimeCompatibilityIssue[] = [];

  for (const node of orderedNodes) {
    if (!SUPPORTED_NODE_TYPE_SET.has(node.type)) {
      issues.push({
        code: 'UNSUPPORTED_NODE_TYPE',
        nodeId: node.id,
        nodeType: node.type,
        path: ['nodes', node.id],
        message: `Node '${node.id}' uses unsupported runtime node type '${node.type}'. Only ${SUPPORTED_LINEAR_RUNTIME_NODE_TYPES.join(', ')} are supported.`,
      });
    }
  }

  const outDegree = new Map<string, number>();
  const inDegree = new Map<string, number>();
  for (const node of orderedNodes) {
    outDegree.set(node.id, 0);
    inDegree.set(node.id, 0);
  }

  for (const edge of graph.edges) {
    outDegree.set(edge.source, (outDegree.get(edge.source) ?? 0) + 1);
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);

    if (edge.conditionOutcome !== undefined) {
      issues.push({
        code: 'UNSUPPORTED_CONDITIONAL_EDGE',
        path: ['edges', edge.id],
        nodeId: edge.source,
        message: `Edge '${edge.id}' uses conditional outcome '${edge.conditionOutcome}'. Conditional branching is not supported by the linear execution runtime.`,
      });
    }
  }

  for (const node of orderedNodes) {
    const outCount = outDegree.get(node.id) ?? 0;
    const inCount = inDegree.get(node.id) ?? 0;
    if (outCount > 1) {
      issues.push({
        code: 'UNSUPPORTED_BRANCHING',
        nodeId: node.id,
        nodeType: node.type,
        path: ['nodes', node.id],
        message: `Node '${node.id}' has ${outCount} outgoing edges. Branching is not supported by the linear execution runtime.`,
      });
    }
    if (inCount > 1) {
      issues.push({
        code: 'UNSUPPORTED_JOIN',
        nodeId: node.id,
        nodeType: node.type,
        path: ['nodes', node.id],
        message: `Node '${node.id}' has ${inCount} incoming edges. Joins are not supported by the linear execution runtime.`,
      });
    }
  }

  const matchesSupportedShape = SUPPORTED_LINEAR_RUNTIME_SHAPES.some(
    (shape) =>
      shape.length === observedShape.length && shape.every((t, i) => observedShape[i] === t),
  );

  if (!matchesSupportedShape) {
    issues.push({
      code: 'UNSUPPORTED_WORKFLOW_SHAPE',
      path: ['nodes'],
      message: `Current runtime supports strictly linear chains (${formatSupportedRuntimeShapes()}); received ${observedShape.join(' -> ') || 'empty graph'}.`,
    });
  }

  if (issues.length === 0) {
    if (graph.edges.length !== orderedNodes.length - 1) {
      issues.push({
        code: 'DISCONNECTED_OR_NON_LINEAR_EDGES',
        path: ['edges'],
        message: `Linear workflow with ${orderedNodes.length} nodes requires exactly ${orderedNodes.length - 1} unconditional edges; received ${graph.edges.length}.`,
      });
    } else {
      for (let i = 0; i < orderedNodes.length - 1; i += 1) {
        const sourceNode = orderedNodes[i];
        const targetNode = orderedNodes[i + 1];
        if (!sourceNode || !targetNode) {
          issues.push({
            code: 'DISCONNECTED_OR_NON_LINEAR_EDGES',
            path: ['edges'],
            message: 'Malformed linear node sequence.',
          });
          break;
        }
        const hasEdge = graph.edges.some(
          (edge) =>
            edge.source === sourceNode.id &&
            edge.target === targetNode.id &&
            edge.conditionOutcome === undefined,
        );
        if (!hasEdge) {
          issues.push({
            code: 'DISCONNECTED_OR_NON_LINEAR_EDGES',
            path: ['edges'],
            nodeId: sourceNode.id,
            message: `Linear workflow requires a single unconditional edge from '${sourceNode.id}' to '${targetNode.id}'.`,
          });
        }
      }
    }
  }

  if (issues.length > 0) {
    return {
      status: 'incompatible',
      runtimeProfile: LINEAR_RUNTIME_PROFILE,
      supportedShapes: SUPPORTED_LINEAR_RUNTIME_SHAPES,
      failureKind: 'unsupported_runtime',
      shape: observedShape,
      issues,
    };
  }

  return {
    status: 'compatible',
    runtimeProfile: LINEAR_RUNTIME_PROFILE,
    supportedShapes: SUPPORTED_LINEAR_RUNTIME_SHAPES,
    topologicalNodeIds: readiness.topologicalNodeIds,
    shape: observedShape,
    issues: [],
  };
}
