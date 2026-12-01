import { WorkflowGraphSchema, type WorkflowGraph } from '@flowforge/contracts';
import { Prisma } from '../client.js';
import {
  ValidationFailedError,
  type RepositoryValidationIssue,
} from '../errors/repository-errors.js';

export const MAX_WORKFLOW_NAME_LENGTH = 200;
export const MAX_WORKFLOW_DESCRIPTION_LENGTH = 2000;

/**
 * Validates a workflow name preserving exact input identity without silent trimming.
 */
export function validateWorkflowName(name: unknown): string {
  if (typeof name !== 'string' || name.trim().length === 0 || name.includes('\0')) {
    throw new ValidationFailedError('Invalid workflow name.', [
      {
        path: ['name'],
        message: 'Workflow name must be a non-empty string.',
      },
    ]);
  }

  if (name.length > MAX_WORKFLOW_NAME_LENGTH) {
    throw new ValidationFailedError('Workflow name exceeds maximum length.', [
      {
        path: ['name'],
        message: `Workflow name must not exceed ${MAX_WORKFLOW_NAME_LENGTH} characters.`,
      },
    ]);
  }

  return name;
}

/**
 * Validates a nullable workflow description.
 */
export function validateWorkflowDescription(description: unknown): string | null {
  if (description === undefined || description === null) {
    return null;
  }

  if (typeof description !== 'string' || description.includes('\0')) {
    throw new ValidationFailedError('Invalid workflow description.', [
      {
        path: ['description'],
        message: 'Workflow description must be a string or null.',
      },
    ]);
  }

  if (description.length > MAX_WORKFLOW_DESCRIPTION_LENGTH) {
    throw new ValidationFailedError('Workflow description exceeds maximum length.', [
      {
        path: ['description'],
        message: `Workflow description must not exceed ${MAX_WORKFLOW_DESCRIPTION_LENGTH} characters.`,
      },
    ]);
  }

  return description;
}

/**
 * Validates draftGraph structurally against Phase 2A @flowforge/contracts WorkflowGraphSchema.
 *
 * DRAFT VALIDATION CONTRACT:
 * - `null`: Explicitly permitted, representing a workflow without a saved draft canvas yet
 *   (stored as database SQL NULL via Prisma.DbNull).
 * - Empty graphs (`{ nodes: [], edges: [] }`): Permitted.
 * - Incomplete drafts (disconnected nodes, missing INPUT/OUTPUT nodes, incomplete node configs
 *   such as `{ config: {} }`, cycles, or dangling edges): Permitted, because graph integrity
 *   and publish-readiness belong to Phase 2B publishing validation, not draft saving.
 * - Structurally malformed payloads (non-object JSON, unknown node types, non-finite coordinates,
 *   unexpected properties, explicit `undefined` values): Strictly rejected with ValidationFailedError
 *   before any database write executes.
 */
export function validateWorkflowDraftGraph(draftGraph: unknown): WorkflowGraph | null {
  if (draftGraph === null) {
    return null;
  }

  const parsed = WorkflowGraphSchema.safeParse(draftGraph);
  if (!parsed.success) {
    const issues: RepositoryValidationIssue[] = parsed.error.issues.map((issue) => ({
      path: [
        'draftGraph',
        ...issue.path.filter(
          (s): s is string | number => typeof s === 'string' || typeof s === 'number',
        ),
      ],
      message: issue.message,
    }));

    throw new ValidationFailedError('Workflow draftGraph failed structural validation.', issues);
  }

  return parsed.data;
}

/**
 * Converts a validated nullable WorkflowGraph into a Prisma JSON write input.
 * Uses Prisma.DbNull so uninitialized or cleared drafts persist as true SQL NULL.
 */
export function toPrismaNullableJsonInput(
  draftGraph: WorkflowGraph | null,
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return draftGraph === null ? Prisma.DbNull : (draftGraph as Prisma.InputJsonValue);
}
