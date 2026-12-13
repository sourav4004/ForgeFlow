import { z } from 'zod';
import {
  CursorPaginationQuerySchema,
  type PaginatedResponseDto,
} from '../api/api-pagination-contracts.js';
import { containsControlCharacters } from '../common/string-guards.js';

export const WORKSPACE_NAME_MIN_LENGTH = 1;
export const WORKSPACE_NAME_MAX_LENGTH = 100;
export const WORKSPACE_SLUG_MIN_LENGTH = 3;
export const WORKSPACE_SLUG_MAX_LENGTH = 64;
export const WORKSPACE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const WORKSPACE_ROLE_VALUES = ['OWNER', 'ADMIN', 'MEMBER'] as const;
export type WorkspaceRoleDto = (typeof WORKSPACE_ROLE_VALUES)[number];

export const WorkspaceNameSchema = z
  .string()
  .refine((value) => !containsControlCharacters(value), {
    message: 'Workspace name must not contain ASCII control characters.',
  })
  .transform((value) => value.trim())
  .pipe(
    z
      .string()
      .min(WORKSPACE_NAME_MIN_LENGTH, 'Workspace name must not be empty.')
      .max(
        WORKSPACE_NAME_MAX_LENGTH,
        `Workspace name must not exceed ${WORKSPACE_NAME_MAX_LENGTH} characters.`,
      ),
  );

export const WorkspaceSlugSchema = z
  .string()
  .min(
    WORKSPACE_SLUG_MIN_LENGTH,
    `Workspace slug must be at least ${WORKSPACE_SLUG_MIN_LENGTH} characters.`,
  )
  .max(
    WORKSPACE_SLUG_MAX_LENGTH,
    `Workspace slug must not exceed ${WORKSPACE_SLUG_MAX_LENGTH} characters.`,
  )
  .refine((value) => !containsControlCharacters(value), {
    message: 'Workspace slug must not contain ASCII control characters.',
  })
  .refine((value) => WORKSPACE_SLUG_PATTERN.test(value), {
    message: 'Workspace slug must use lowercase letters, digits, and single internal hyphens only.',
  });

export const CreateWorkspaceRequestSchema = z
  .object({
    name: WorkspaceNameSchema,
    slug: WorkspaceSlugSchema,
  })
  .strict();

export type CreateWorkspaceRequestDto = z.infer<typeof CreateWorkspaceRequestSchema>;

export const WorkspaceListQuerySchema = CursorPaginationQuerySchema;
export type WorkspaceListQueryDto = z.infer<typeof WorkspaceListQuerySchema>;

export interface WorkspaceDto {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly role: WorkspaceRoleDto;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type WorkspaceListResponseDto = PaginatedResponseDto<WorkspaceDto>;
