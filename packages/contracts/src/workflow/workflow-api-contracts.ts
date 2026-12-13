import { z } from 'zod';
import {
  type ContractJsonValue,
  CursorPaginationQuerySchema,
  type PaginatedResponseDto,
} from '../api/api-pagination-contracts.js';
import { WorkflowGraphSchema } from './workflow-graph.js';

export const WORKFLOW_API_NAME_MAX_LENGTH = 200;
export const WORKFLOW_API_DESCRIPTION_MAX_LENGTH = 2000;

export const WorkflowApiNameSchema = z
  .string()
  .refine((value) => value.trim().length > 0 && !value.includes('\0'), {
    message: 'Workflow name must be a non-empty string without null bytes.',
  })
  .refine((value) => value.length <= WORKFLOW_API_NAME_MAX_LENGTH, {
    message: `Workflow name must not exceed ${WORKFLOW_API_NAME_MAX_LENGTH} characters.`,
  });

export const WorkflowApiDescriptionSchema = z
  .string()
  .refine((value) => !value.includes('\0'), {
    message: 'Workflow description must not contain null bytes.',
  })
  .refine((value) => value.length <= WORKFLOW_API_DESCRIPTION_MAX_LENGTH, {
    message: `Workflow description must not exceed ${WORKFLOW_API_DESCRIPTION_MAX_LENGTH} characters.`,
  })
  .nullable();

export const CreateWorkflowRequestSchema = z
  .object({
    name: WorkflowApiNameSchema,
    description: WorkflowApiDescriptionSchema.optional(),
    draftGraph: WorkflowGraphSchema.nullable().optional(),
  })
  .strict();

export type CreateWorkflowRequestDto = z.infer<typeof CreateWorkflowRequestSchema>;

export const UpdateWorkflowRequestSchema = z
  .object({
    name: WorkflowApiNameSchema.optional(),
    description: WorkflowApiDescriptionSchema.optional(),
    draftGraph: WorkflowGraphSchema.nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.name === undefined &&
      value.description === undefined &&
      value.draftGraph === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: [],
        message: 'At least one of name, description, or draftGraph must be provided.',
      });
    }
  });

export type UpdateWorkflowRequestDto = z.infer<typeof UpdateWorkflowRequestSchema>;

export const WorkflowListQuerySchema = CursorPaginationQuerySchema;
export type WorkflowListQueryDto = z.infer<typeof WorkflowListQuerySchema>;

export const WorkflowVersionListQuerySchema = CursorPaginationQuerySchema;
export type WorkflowVersionListQueryDto = z.infer<typeof WorkflowVersionListQuerySchema>;

export interface WorkflowSummaryDto {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly description: string | null;
  readonly createdById: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkflowDetailDto extends WorkflowSummaryDto {
  readonly draftGraph: ContractJsonValue | null;
}

export type WorkflowListResponseDto = PaginatedResponseDto<WorkflowSummaryDto>;

export interface WorkflowVersionSummaryDto {
  readonly id: string;
  readonly workflowId: string;
  readonly versionNumber: number;
  readonly createdAt: string;
}

export interface WorkflowVersionDetailDto extends WorkflowVersionSummaryDto {
  readonly definition: ContractJsonValue;
}

export type WorkflowVersionListResponseDto = PaginatedResponseDto<WorkflowVersionSummaryDto>;

export type PublishWorkflowOutcomeStatusDto = 'created' | 'reused_latest';

export interface PublishWorkflowAdvisoryDto {
  readonly code: string;
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export interface PublishWorkflowResponseDto {
  readonly status: PublishWorkflowOutcomeStatusDto;
  readonly workflowId: string;
  readonly workflowVersionId: string;
  readonly versionNumber: number;
  readonly definition: ContractJsonValue;
  readonly advisories: readonly PublishWorkflowAdvisoryDto[];
  readonly topologicalNodeIds: readonly string[];
  readonly createdAt: string;
}
