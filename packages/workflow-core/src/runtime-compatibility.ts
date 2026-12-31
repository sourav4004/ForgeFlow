import {
  LlmNodeConfigSchema,
  RagNodeConfigSchema,
  TransformNodeConfigSchema,
  WorkflowGraphSchema,
  type TemplateSegment,
  type TransformRule,
  type ValueReference,
  type WorkflowGraph,
  type WorkflowNode,
  type WorkflowNodeType,
} from '@flowforge/contracts';
import { validateWorkflowPublishReadiness } from './publish-readiness.js';

export const LINEAR_RUNTIME_PROFILE = 'linear-v1' as const;

export const SUPPORTED_LINEAR_RUNTIME_NODE_TYPES: readonly WorkflowNodeType[] = Object.freeze([
  'INPUT',
  'RAG',
  'TRANSFORM',
  'LLM',
  'OUTPUT',
]);

const SUPPORTED_NODE_TYPE_SET: ReadonlySet<string> = new Set(SUPPORTED_LINEAR_RUNTIME_NODE_TYPES);

/**
 * Supported `linear-v1` execution runtime shapes.
 * Extensible in future DAG milestones without altering structural or publish-readiness validators.
 */
export const SUPPORTED_LINEAR_RUNTIME_SHAPES: readonly (readonly WorkflowNodeType[])[] =
  Object.freeze([
    Object.freeze(['INPUT', 'TRANSFORM', 'OUTPUT'] as const),
    Object.freeze(['INPUT', 'LLM', 'OUTPUT'] as const),
    Object.freeze(['INPUT', 'TRANSFORM', 'LLM', 'OUTPUT'] as const),
    Object.freeze(['INPUT', 'RAG', 'TRANSFORM', 'LLM', 'OUTPUT'] as const),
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
  | 'UNGROUNDED_RAG_WORKFLOW'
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

  if (issues.length === 0) {
    if (
      observedShape.length === 5 &&
      observedShape[0] === 'INPUT' &&
      observedShape[1] === 'RAG' &&
      observedShape[2] === 'TRANSFORM' &&
      observedShape[3] === 'LLM' &&
      observedShape[4] === 'OUTPUT'
    ) {
      validateGroundedRagDataFlow(orderedNodes, issues);
    } else {
      for (const node of orderedNodes) {
        if (node.type !== 'LLM') {
          continue;
        }
        const parsedLlm = LlmNodeConfigSchema.safeParse(node.config);
        if (parsedLlm.success && parsedLlm.data.responseMode === 'grounded_rag_answer') {
          issues.push({
            code: 'UNGROUNDED_RAG_WORKFLOW',
            nodeId: node.id,
            nodeType: node.type,
            path: ['nodes', node.id, 'config', 'responseMode'],
            message: `LLM node '${node.id}' enables responseMode 'grounded_rag_answer', which is only supported on grounded INPUT -> RAG -> TRANSFORM -> LLM -> OUTPUT workflows.`,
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

function validateGroundedRagDataFlow(
  orderedNodes: readonly WorkflowNode[],
  issues: WorkflowRuntimeCompatibilityIssue[],
): void {
  const inputNode = orderedNodes[0];
  const ragNode = orderedNodes[1];
  const transformNode = orderedNodes[2];
  const llmNode = orderedNodes[3];
  if (!inputNode || !ragNode || !transformNode || !llmNode) {
    return;
  }

  const parsedRag = RagNodeConfigSchema.safeParse(ragNode.config);
  const parsedTransform = TransformNodeConfigSchema.safeParse(transformNode.config);
  const parsedLlm = LlmNodeConfigSchema.safeParse(llmNode.config);
  if (!parsedRag.success || !parsedTransform.success || !parsedLlm.success) {
    issues.push({
      code: 'UNGROUNDED_RAG_WORKFLOW',
      path: ['nodes'],
      message: 'Grounded RAG workflow requires valid RAG, TRANSFORM, and LLM node configurations.',
    });
    return;
  }

  const ragConfig = parsedRag.data;
  const transformConfig = parsedTransform.data;
  const llmConfig = parsedLlm.data;

  // Enforce trust separation: LLM prompt must consume the grounded TRANSFORM output field,
  // never a literal prompt or raw bypass (and systemInstruction stays static string-only).
  if (llmConfig.prompt.type !== 'reference') {
    issues.push({
      code: 'UNGROUNDED_RAG_WORKFLOW',
      nodeId: llmNode.id,
      nodeType: llmNode.type,
      path: ['nodes', llmNode.id, 'config', 'prompt'],
      message: `Grounded RAG workflow requires LLM node '${llmNode.id}' prompt to reference TRANSFORM node '${transformNode.id}' rather than a literal prompt.`,
    });
    return;
  }

  const promptRef = llmConfig.prompt.reference;
  if (promptRef.source !== 'node_output' || promptRef.nodeId !== transformNode.id) {
    issues.push({
      code: 'UNGROUNDED_RAG_WORKFLOW',
      nodeId: llmNode.id,
      nodeType: llmNode.type,
      path: ['nodes', llmNode.id, 'config', 'prompt'],
      message: `Grounded RAG workflow requires LLM node '${llmNode.id}' prompt to reference output from TRANSFORM node '${transformNode.id}'.`,
    });
    return;
  }

  if (promptRef.path.length !== 1 || !promptRef.path[0]) {
    issues.push({
      code: 'UNGROUNDED_RAG_WORKFLOW',
      nodeId: llmNode.id,
      nodeType: llmNode.type,
      path: ['nodes', llmNode.id, 'config', 'prompt', 'reference', 'path'],
      message: `Grounded RAG workflow requires LLM node '${llmNode.id}' prompt to reference a single grounded TRANSFORM output key (e.g. ['groundedPrompt']).`,
    });
    return;
  }

  const targetKey = promptRef.path[0];
  // Last rule writing targetKey wins at runtime in TransformNodeExecutor.
  const effectiveRules = new Map<string, TransformRule>();
  for (const rule of transformConfig.rules) {
    effectiveRules.set(rule.targetKey, rule);
  }

  const effectiveRule = effectiveRules.get(targetKey);
  if (!effectiveRule || effectiveRule.operation !== 'template_string') {
    issues.push({
      code: 'UNGROUNDED_RAG_WORKFLOW',
      nodeId: transformNode.id,
      nodeType: transformNode.type,
      path: ['nodes', transformNode.id, 'config', 'rules'],
      message: `TRANSFORM node '${transformNode.id}' must produce '${targetKey}' via a template_string rule combining the question/query and RAG retrieved context.`,
    });
    return;
  }

  const includesRagContext = effectiveRule.segments.some(
    (segment) =>
      segment.type === 'reference' &&
      segment.reference.source === 'node_output' &&
      segment.reference.nodeId === ragNode.id &&
      segment.reference.path.length === 1 &&
      segment.reference.path[0] === 'context',
  );
  if (!includesRagContext) {
    issues.push({
      code: 'UNGROUNDED_RAG_WORKFLOW',
      nodeId: transformNode.id,
      nodeType: transformNode.type,
      path: ['nodes', transformNode.id, 'config', 'rules'],
      message: `TRANSFORM output '${targetKey}' must include retrieved context via node_output.${ragNode.id}.context.`,
    });
  }

  if (ragConfig.query.type === 'reference') {
    const queryRef = ragConfig.query.reference;
    const includesMatchingQueryRef = effectiveRule.segments.some(
      (segment) =>
        segment.type === 'reference' &&
        areSameValueReference(segment.reference, queryRef, inputNode.id),
    );
    if (!includesMatchingQueryRef) {
      issues.push({
        code: 'UNGROUNDED_RAG_WORKFLOW',
        nodeId: transformNode.id,
        nodeType: transformNode.type,
        path: ['nodes', transformNode.id, 'config', 'rules'],
        message: `TRANSFORM output '${targetKey}' must include the same question reference used by RAG node '${ragNode.id}'.`,
      });
    }
  } else {
    const literalQuery = ragConfig.query.value.trim();
    if (!templateIncludesLiteralText(effectiveRule.segments, literalQuery)) {
      issues.push({
        code: 'UNGROUNDED_RAG_WORKFLOW',
        nodeId: transformNode.id,
        nodeType: transformNode.type,
        path: ['nodes', transformNode.id, 'config', 'rules'],
        message: `TRANSFORM output '${targetKey}' must include the literal query text configured on RAG node '${ragNode.id}'.`,
      });
    }
  }
}

function normalizeInputRef(
  ref: ValueReference,
  inputNodeId: string,
): { readonly field: string; readonly path: readonly string[] } | null {
  if (ref.source === 'input') {
    return { field: ref.field, path: ref.path };
  }
  if (ref.source === 'node_output' && ref.nodeId === inputNodeId && ref.path.length >= 1) {
    const [field, ...rest] = ref.path;
    return field ? { field, path: rest } : null;
  }
  return null;
}

function areSameValueReference(
  left: ValueReference,
  right: ValueReference,
  inputNodeId: string,
): boolean {
  const normLeft = normalizeInputRef(left, inputNodeId);
  const normRight = normalizeInputRef(right, inputNodeId);
  if (normLeft !== null && normRight !== null) {
    return (
      normLeft.field === normRight.field &&
      normLeft.path.length === normRight.path.length &&
      normLeft.path.every((segment, idx) => segment === normRight.path[idx])
    );
  }
  if (left.source !== right.source) {
    return false;
  }
  if (left.source === 'node_output' && right.source === 'node_output') {
    return (
      left.nodeId === right.nodeId &&
      left.path.length === right.path.length &&
      left.path.every((segment, idx) => segment === right.path[idx])
    );
  }
  return false;
}

const WORD_CHAR_PATTERN = /[\p{L}\p{M}\p{N}_]/u;

function isWordCodePoint(codePoint: number | undefined): boolean {
  if (codePoint === undefined) {
    return false;
  }
  return WORD_CHAR_PATTERN.test(String.fromCodePoint(codePoint));
}

function getPreviousCodePoint(text: string, index: number): number | undefined {
  if (index <= 0) {
    return undefined;
  }
  const prevUnit = text.charCodeAt(index - 1);
  // Handle UTF-16 surrogate pairs cleanly for non-BMP Unicode letters/symbols.
  if (prevUnit >= 0xdc00 && prevUnit <= 0xdfff && index >= 2) {
    const highUnit = text.charCodeAt(index - 2);
    if (highUnit >= 0xd800 && highUnit <= 0xdbff) {
      return text.codePointAt(index - 2);
    }
  }
  return text.codePointAt(index - 1);
}

function getLastCodePoint(text: string): number | undefined {
  return getPreviousCodePoint(text, text.length);
}

function containsBoundaryAwareLiteral(haystack: string, needle: string): boolean {
  if (needle.length === 0) {
    return false;
  }
  const startsWithWord = isWordCodePoint(needle.codePointAt(0));
  const endsWithWord = isWordCodePoint(getLastCodePoint(needle));

  let searchFrom = 0;
  while (searchFrom <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, searchFrom);
    if (idx === -1) {
      return false;
    }
    const endIdx = idx + needle.length;
    const leftOk =
      !startsWithWord || idx === 0 || !isWordCodePoint(getPreviousCodePoint(haystack, idx));
    const rightOk =
      !endsWithWord || endIdx === haystack.length || !isWordCodePoint(haystack.codePointAt(endIdx));
    if (leftOk && rightOk) {
      return true;
    }
    searchFrom = idx + 1;
  }
  return false;
}

function templateIncludesLiteralText(
  segments: readonly TemplateSegment[],
  needle: string,
): boolean {
  let contiguousRun = '';
  for (const segment of segments) {
    if (segment.type === 'text') {
      contiguousRun += segment.text;
    } else {
      if (contiguousRun.length > 0 && containsBoundaryAwareLiteral(contiguousRun, needle)) {
        return true;
      }
      contiguousRun = '';
    }
  }
  return contiguousRun.length > 0 && containsBoundaryAwareLiteral(contiguousRun, needle);
}
