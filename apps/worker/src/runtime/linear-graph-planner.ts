import { ConfiguredWorkflowNodeSchema, WorkflowGraphSchema } from '@flowforge/contracts';
import { validateWorkflowRuntimeCompatibility } from '@flowforge/workflow-core';
import {
  InvalidPublishedWorkflowError,
  MissingDataReferenceError,
  UnsupportedNodeOperationError,
  UnsupportedWorkflowShapeError,
} from './runtime-errors.js';
import { type LinearWorkflowExecutionPlan, type LinearWorkflowNodePlan } from './runtime-types.js';

/**
 * Validates an immutable published WorkflowVersion.definition using the shared
 * `@flowforge/workflow-core` `validateWorkflowRuntimeCompatibility` validator and
 * parses strict node configs for execution planning.
 */
export function planLinearWorkflow(definition: unknown): LinearWorkflowExecutionPlan {
  const compatibility = validateWorkflowRuntimeCompatibility(definition);
  if (compatibility.status === 'incompatible') {
    const firstIssue = compatibility.issues[0];
    const details = compatibility.issues.map((issue) =>
      issue.stage && issue.detailCode
        ? `[${issue.stage}:${issue.detailCode}] ${issue.message}`
        : `[${issue.code}] ${issue.message}`,
    );

    if (firstIssue?.code === 'INVALID_STRUCTURE') {
      throw new InvalidPublishedWorkflowError(
        'Published workflow version definition failed structural graph validation.',
        compatibility.issues.map((issue) => issue.message),
      );
    }

    if (firstIssue?.code === 'MISSING_DATA_REFERENCE') {
      throw new MissingDataReferenceError(
        `Published workflow reference validation failed: ${firstIssue.message}`,
      );
    }

    if (firstIssue?.code === 'PUBLISH_BLOCKED') {
      throw new InvalidPublishedWorkflowError(
        `Published workflow definition failed static readiness validation: ${firstIssue.message}`,
        details,
      );
    }

    if (firstIssue?.code === 'UNSUPPORTED_NODE_TYPE') {
      throw new UnsupportedNodeOperationError(firstIssue.message);
    }

    throw new UnsupportedWorkflowShapeError(
      firstIssue?.message ?? 'Published workflow shape is not supported by the linear runtime.',
    );
  }

  const parsedGraph = WorkflowGraphSchema.parse(definition);
  const nodesById = new Map(parsedGraph.nodes.map((node) => [node.id, node] as const));

  let inputNode: LinearWorkflowExecutionPlan['inputNode'] | undefined;
  let ragNode: LinearWorkflowExecutionPlan['ragNode'];
  let transformNode: LinearWorkflowExecutionPlan['transformNode'];
  let llmNode: LinearWorkflowExecutionPlan['llmNode'];
  let outputNode: LinearWorkflowExecutionPlan['outputNode'] | undefined;
  const orderedNodes: LinearWorkflowNodePlan[] = [];

  for (const nodeId of compatibility.topologicalNodeIds) {
    const rawNode = nodesById.get(nodeId);
    if (!rawNode) {
      throw new InvalidPublishedWorkflowError(
        'Topological execution order does not match published workflow nodes.',
      );
    }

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
    } else if (data.type === 'RAG') {
      ragNode = { id: data.id, type: 'RAG', config: data.config };
      orderedNodes.push(ragNode);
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
    ...(ragNode ? { ragNode } : {}),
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
