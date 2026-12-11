import { ConfiguredWorkflowNodeSchema, WorkflowGraphSchema } from '@flowforge/contracts';
import { validateWorkflowPublishReadiness } from '@flowforge/workflow-core';
import {
  InvalidPublishedWorkflowError,
  MissingDataReferenceError,
  UnsupportedNodeOperationError,
  UnsupportedWorkflowShapeError,
} from './runtime-errors.js';
import { type LinearWorkflowExecutionPlan, type LinearWorkflowNodePlan } from './runtime-types.js';

/**
 * Validates an immutable published WorkflowVersion.definition using `@flowforge/contracts`
 * and `@flowforge/workflow-core`, then enforces Phase 3A's strictly linear graph shape:
 * `INPUT -> TRANSFORM -> OUTPUT` (3 nodes, 2 unconditional edges).
 */
export function planPhase3ALinearWorkflow(definition: unknown): LinearWorkflowExecutionPlan {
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

  if (
    graph.nodes.length !== 3 ||
    graph.edges.length !== 2 ||
    readiness.topologicalNodeIds.length !== 3
  ) {
    throw new UnsupportedWorkflowShapeError(
      `Phase 3A runtime supports strictly 3 nodes and 2 edges (INPUT -> TRANSFORM -> OUTPUT); received ${graph.nodes.length} nodes and ${graph.edges.length} edges.`,
    );
  }

  const nodesById = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const [firstId, secondId, thirdId] = readiness.topologicalNodeIds;
  const rawFirst = firstId ? nodesById.get(firstId) : undefined;
  const rawSecond = secondId ? nodesById.get(secondId) : undefined;
  const rawThird = thirdId ? nodesById.get(thirdId) : undefined;

  if (!rawFirst || !rawSecond || !rawThird) {
    throw new InvalidPublishedWorkflowError(
      'Topological execution order does not match published workflow nodes.',
    );
  }

  const supportedSet = new Set(['INPUT', 'TRANSFORM', 'OUTPUT']);
  for (const node of [rawFirst, rawSecond, rawThird]) {
    if (!supportedSet.has(node.type)) {
      throw new UnsupportedNodeOperationError(
        `Node '${node.id}' uses unsupported Phase 3A node type '${node.type}'. Only INPUT, TRANSFORM, and OUTPUT are supported.`,
      );
    }
  }

  if (rawFirst.type !== 'INPUT' || rawSecond.type !== 'TRANSFORM' || rawThird.type !== 'OUTPUT') {
    throw new UnsupportedWorkflowShapeError(
      `Phase 3A requires exact topological order INPUT -> TRANSFORM -> OUTPUT; received ${rawFirst.type} -> ${rawSecond.type} -> ${rawThird.type}.`,
    );
  }

  const hasInputToTransform = graph.edges.some(
    (edge) =>
      edge.source === rawFirst.id &&
      edge.target === rawSecond.id &&
      edge.conditionOutcome === undefined,
  );
  const hasTransformToOutput = graph.edges.some(
    (edge) =>
      edge.source === rawSecond.id &&
      edge.target === rawThird.id &&
      edge.conditionOutcome === undefined,
  );

  if (!hasInputToTransform || !hasTransformToOutput) {
    throw new UnsupportedWorkflowShapeError(
      'Phase 3A requires a single unconditional linear chain INPUT -> TRANSFORM -> OUTPUT.',
    );
  }

  const parsedFirst = ConfiguredWorkflowNodeSchema.safeParse(rawFirst);
  const parsedSecond = ConfiguredWorkflowNodeSchema.safeParse(rawSecond);
  const parsedThird = ConfiguredWorkflowNodeSchema.safeParse(rawThird);

  if (
    !parsedFirst.success ||
    parsedFirst.data.type !== 'INPUT' ||
    !parsedSecond.success ||
    parsedSecond.data.type !== 'TRANSFORM' ||
    !parsedThird.success ||
    parsedThird.data.type !== 'OUTPUT'
  ) {
    throw new InvalidPublishedWorkflowError(
      'Published workflow node configurations failed strict Phase 2A schema parsing.',
    );
  }

  const inputNode: LinearWorkflowNodePlan<'INPUT', typeof parsedFirst.data.config> = {
    id: parsedFirst.data.id,
    type: 'INPUT',
    config: parsedFirst.data.config,
  };
  const transformNode: LinearWorkflowNodePlan<'TRANSFORM', typeof parsedSecond.data.config> = {
    id: parsedSecond.data.id,
    type: 'TRANSFORM',
    config: parsedSecond.data.config,
  };
  const outputNode: LinearWorkflowNodePlan<'OUTPUT', typeof parsedThird.data.config> = {
    id: parsedThird.data.id,
    type: 'OUTPUT',
    config: parsedThird.data.config,
  };

  return {
    inputNode,
    transformNode,
    outputNode,
    orderedNodes: [inputNode, transformNode, outputNode],
  };
}
