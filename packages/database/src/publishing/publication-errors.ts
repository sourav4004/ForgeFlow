import type { WorkflowPublishReadinessBlockingIssue } from '@flowforge/workflow-core';
import {
  ValidationFailedError,
  type RepositoryValidationIssue,
} from '../errors/repository-errors.js';

/**
 * Emitted when a user attempts to publish a workflow whose persisted draftGraph is SQL NULL.
 */
export class WorkflowDraftMissingError extends ValidationFailedError {
  constructor(
    message = 'Workflow draftGraph is missing and must be saved before publishing.',
    options?: ErrorOptions,
  ) {
    super(
      message,
      [
        {
          path: ['draftGraph'],
          message: 'Workflow draftGraph cannot be null when publishing.',
        },
      ],
      options,
    );
  }
}

/**
 * Emitted when the workflow draftGraph fails structural or Phase 2B static publish-readiness checks.
 * Preserves sanitized stage-tagged blocking diagnostics without exposing raw payloads or DB internals.
 */
export class WorkflowPublishValidationError extends ValidationFailedError {
  public readonly blockingIssues: readonly WorkflowPublishReadinessBlockingIssue[];

  constructor(
    message: string,
    blockingIssues: readonly WorkflowPublishReadinessBlockingIssue[],
    options?: ErrorOptions,
  ) {
    const mappedIssues: RepositoryValidationIssue[] = blockingIssues.map((issue) => ({
      path: issue.path,
      message: `[${issue.stage}:${issue.code}] ${issue.message}`,
    }));

    super(message, mappedIssues, options);
    this.blockingIssues = blockingIssues;
  }
}
