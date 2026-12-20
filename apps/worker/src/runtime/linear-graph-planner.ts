import { ConfiguredWorkflowNodeSchema, WorkflowGraphSchema } from '@flowforge/contracts';
import { validateWorkflowPublishReadiness } from '@flowforge/workflow-core';
import {
  InvalidPublishedWorkflowError,
  MissingDataReferenceError,
  UnsupportedNodeOperationError,
  UnsupportedWorkflowShapeError,
} from './runtime-errors.js';
import { type LinearWorkflowExecutionPlan, type LinearWorkflowNodePlan } from './runtime-types.js';

const SUPPORTED_NODE_TYPES = new Set(['INPUT', 'TRANSFORM', 'LLM', 'OUTPUT']);

const SUPPORTED_LINEAR_SHAPES: readonly (readonly string[])[] = [
  ['INPUT', 'TRANSFORM', 'OUTPUT'],
  ['INPUT', 'LLM', 'OUTPUT'],
  ['INPUT', 'TRANSFORM', 'LLM', 'OUTPUT'],
];

/**
 * Validates an immutable published WorkflowVersion.definition using `@flowforge/contracts`
 * and `@flowforge/workflow-core`, then enforces the supported strictly linear unconditional shapes:
 * - `INPUT -> TRANSFORM -> OUTPUT`
 * - `INPUT -> LLM -> OUTPUT`
 * - `INPUT -> TRANSFORM -> LLM -> OUTPUT`
 */
export function planLinearWorkflow(definition: unknown): LinearWorkflowExecutionPlan {
  const parsedGraph = WorkflowGraphSchema.safeParse(definition);
  if (!parsedGraph.success) {
    throw new InvalidPublishedWorkflowError(
      'Published workflow version definition failed structural graph validation.',
      parsedGraph.error.issues.map((issue) => issue.message),
    );
  }

  const graph = parsedGraph.data;
  const readiness = validateWorkflowPublishReadiness(graph);
  if (readiness.status === 'blocked') {
    const firstIssue = readiness.blockingIssues[0];
    const details = readiness.blockingIssues.map(
      (issue) => `[${issue.stage}:${issue.code}] ${issue.message}`,
    );

    if (
      firstIssue?.stage === 'node_output_references' ||
      firstIssue?.stage === 'input_references'
    ) {
      throw new MissingDataReferenceError(
        `Published workflow reference validation failed: ${firstIssue.message}`,
      );
    }

    throw new InvalidPublishedWorkflowError(
      `Published workflow definition failed static readiness validation: ${firstIssue?.message ?? 'blocked'}`,
      details,
    );
  }

  const nodesById = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const orderedRawNodes = readiness.topologicalNodeIds.map((id) => nodesById.get(id));

  if (
    orderedRawNodes.length !== graph.nodes.length ||
    orderedRawNodes.some((node) => node === undefined)
  ) {
    throw new InvalidPublishedWorkflowError(
      'Topological execution order does not match published workflow nodes.',
    );
  }

  const validRawNodes = orderedRawNodes.filter((n): n is NonNullable<typeof n> => n !== undefined);

  for (const node of validRawNodes) {
    if (!SUPPORTED_NODE_TYPES.has(node.type)) {
      throw new UnsupportedNodeOperationError(
        `Node '${node.id}' uses unsupported runtime node type '${node.type}'. Only INPUT, TRANSFORM, LLM, and OUTPUT are supported.`,
      );
    }
  }

  const observedShape = validRawNodes.map((n) => n.type);
  const matchesSupportedShape = SUPPORTED_LINEAR_SHAPES.some(
    (shape) =>
      shape.length === observedShape.length && shape.every((t, i) => observedShape[i] === t),
  );

  if (!matchesSupportedShape) {
    throw new UnsupportedWorkflowShapeError(
      `Runtime supports strictly linear chains (INPUT -> TRANSFORM -> OUTPUT, INPUT -> LLM -> OUTPUT, or INPUT -> TRANSFORM -> LLM -> OUTPUT); received ${observedShape.join(' -> ') || 'empty graph'}.`,
    );
  }

  if (graph.edges.length !== validRawNodes.length - 1) {
    throw new UnsupportedWorkflowShapeError(
      `Linear workflow with ${validRawNodes.length} nodes requires exactly ${validRawNodes.length - 1} unconditional edges; received ${graph.edges.length}.`,
    );
  }

  for (let i = 0; i < validRawNodes.length - 1; i += 1) {
    const sourceNode = validRawNodes[i];
    const targetNode = validRawNodes[i + 1];
    if (!sourceNode || !targetNode) {
      throw new InvalidPublishedWorkflowError('Malformed linear node sequence.');
    }

    const hasEdge = graph.edges.some(
      (edge) =>
        edge.source === sourceNode.id &&
        edge.target === targetNode.id &&
        edge.conditionOutcome === undefined,
    );
    if (!hasEdge) {
      throw new UnsupportedWorkflowShapeError(
        `Linear workflow requires a single unconditional edge from '${sourceNode.id}' to '${targetNode.id}'.`,
      );
    }
  }

  let inputNode: LinearWorkflowExecutionPlan['inputNode'] | undefined;
  let transformNode: LinearWorkflowExecutionPlan['transformNode'];
  let llmNode: LinearWorkflowExecutionPlan['llmNode'];
  let outputNode: LinearWorkflowExecutionPlan['outputNode'] | undefined;
  const orderedNodes: LinearWorkflowNodePlan[] = [];

  for (const rawNode of validRawNodes) {
    const parsedNode = ConfiguredWorkflowNodeSchema.safeParse(rawNode);
    if (!parsedNode.success) {
      throw new InvalidPublishedWorkflowError(
        `Published node '${rawNode.id}' configuration failed strict schema parsing.`,
      );
    }

    const data = parsedNode.data;
    if (data.type === 'INPUT') {
      inputNode = { id: data.id, type: 'INPUT', config: data.config };
      orderedNodes.push(inputNode);
    } else if (data.type === 'TRANSFORM') {
      transformNode = { id: data.id, type: 'TRANSFORM', config: data.config };
      orderedNodes.push(transformNode);
    } else if (data.type === 'LLM') {
      llmNode = { id: data.id, type: 'LLM', config: data.config };
      orderedNodes.push(llmNode);
    } else if (data.type === 'OUTPUT') {
      outputNode = { id: data.id, type: 'OUTPUT', config: data.config };
      orderedNodes.push(outputNode);
    } else {
      throw new UnsupportedNodeOperationError(
        `Node '${data.id}' uses unsupported runtime node type '${data.type}'.`,
      );
    }
  }

  if (!inputNode || !outputNode) {
    throw new UnsupportedWorkflowShapeError(
      'Linear workflow must start with INPUT and end with OUTPUT.',
    );
  }

  return {
    inputNode,
    ...(transformNode ? { transformNode } : {}),
    ...(llmNode ? { llmNode } : {}),
    outputNode,
    orderedNodes,
  };
}

/**
 * Backward-compatible alias for existing Phase 3A callers and tests.
 */
export const planPhase3ALinearWorkflow = planLinearWorkflow;
