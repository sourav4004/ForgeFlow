import { describe, expect, it } from 'vitest';
import {
  CreateExecutionRequestSchema,
  CreateWorkflowRequestSchema,
  CreateWorkspaceRequestSchema,
  CursorPaginationQuerySchema,
  EntityIdSchema,
  ExecutionEventListQuerySchema,
  ExecutionIdempotencyKeySchema,
  ExecutionListQuerySchema,
  MAX_API_PAGE_LIMIT,
  NodeExecutionListQuerySchema,
  UpdateWorkflowRequestSchema,
  WORKFLOW_API_NAME_MAX_LENGTH,
  WORKSPACE_SLUG_MAX_LENGTH,
} from '../src/index.js';

describe('@flowforge/contracts - Phase 3B-B API Contracts', () => {
  describe('EntityIdSchema and CursorPaginationQuerySchema', () => {
    it('accepts valid resource IDs and pagination parameters', () => {
      expect(EntityIdSchema.parse('550e8400-e29b-41d4-a716-446655440000')).toBe(
        '550e8400-e29b-41d4-a716-446655440000',
      );
      expect(EntityIdSchema.parse('ws-alpha_01')).toBe('ws-alpha_01');

      expect(CursorPaginationQuerySchema.parse({})).toEqual({});
      expect(CursorPaginationQuerySchema.parse({ limit: '25', cursor: 'ws-1' })).toEqual({
        limit: 25,
        cursor: 'ws-1',
      });
      expect(CursorPaginationQuerySchema.parse({ limit: MAX_API_PAGE_LIMIT })).toEqual({
        limit: MAX_API_PAGE_LIMIT,
      });
    });

    it('rejects unsafe IDs, invalid pagination limits, and unknown query keys', () => {
      for (const badId of ['', ' ws-1', 'ws-1 ', 'ws/1', 'ws?1', 'ws\n1', 'x'.repeat(129)]) {
        expect(EntityIdSchema.safeParse(badId).success).toBe(false);
      }

      for (const badLimit of [0, -1, 101, 1.5, '', '0', '10abc', ['10'], true]) {
        expect(CursorPaginationQuerySchema.safeParse({ limit: badLimit }).success).toBe(false);
      }

      expect(CursorPaginationQuerySchema.safeParse({ extraField: '1' }).success).toBe(false);
    });
  });

  describe('Workspace Contracts', () => {
    it('validates workspace name trimming and strict slug rules while rejecting unknown fields', () => {
      expect(
        CreateWorkspaceRequestSchema.parse({ name: '  Platform Team  ', slug: 'platform-team-01' }),
      ).toEqual({
        name: 'Platform Team',
        slug: 'platform-team-01',
      });

      for (const badSlug of [
        'ab',
        'UpperCase',
        'under_score',
        'bad--hyphen',
        '-leading',
        'trailing-',
        'a'.repeat(WORKSPACE_SLUG_MAX_LENGTH + 1),
      ]) {
        expect(
          CreateWorkspaceRequestSchema.safeParse({ name: 'Valid', slug: badSlug }).success,
        ).toBe(false);
      }

      expect(
        CreateWorkspaceRequestSchema.safeParse({
          name: 'Valid',
          slug: 'valid-slug',
          role: 'OWNER',
        }).success,
      ).toBe(false);
    });
  });

  describe('Workflow & Publishing Contracts', () => {
    it('preserves workflow names verbatim, supports null draft clearing, and requires at least one PATCH field', () => {
      expect(
        CreateWorkflowRequestSchema.parse({
          name: '  PR Automation  ',
          description: null,
          draftGraph: null,
        }),
      ).toEqual({
        name: '  PR Automation  ',
        description: null,
        draftGraph: null,
      });

      expect(CreateWorkflowRequestSchema.safeParse({ name: '   ' }).success).toBe(false);
      expect(
        CreateWorkflowRequestSchema.safeParse({
          name: 'a'.repeat(WORKFLOW_API_NAME_MAX_LENGTH + 1),
        }).success,
      ).toBe(false);
      expect(
        CreateWorkflowRequestSchema.safeParse({
          name: 'Valid',
          workspaceId: 'spoofed-workspace',
        }).success,
      ).toBe(false);

      expect(UpdateWorkflowRequestSchema.safeParse({}).success).toBe(false);
      expect(UpdateWorkflowRequestSchema.safeParse({ name: 'Renamed' }).success).toBe(true);
      expect(UpdateWorkflowRequestSchema.safeParse({ draftGraph: null }).success).toBe(true);
    });
  });

  describe('Execution & Event Contracts', () => {
    it('validates idempotency keys, manual execution trigger payloads, and list query filters', () => {
      expect(ExecutionIdempotencyKeySchema.parse('req_01:alpha-beta.v1')).toBe(
        'req_01:alpha-beta.v1',
      );
      for (const badKey of ['', 'has spaces', 'bad/slash', 'k'.repeat(129)]) {
        expect(ExecutionIdempotencyKeySchema.safeParse(badKey).success).toBe(false);
      }

      expect(
        CreateExecutionRequestSchema.parse({
          workflowVersionId: 'ver-1',
        }),
      ).toEqual({
        workflowVersionId: 'ver-1',
      });

      expect(
        CreateExecutionRequestSchema.safeParse({
          workflowVersionId: 'ver-1',
          triggerType: 'WEBHOOK',
        }).success,
      ).toBe(false);

      expect(
        CreateExecutionRequestSchema.safeParse({
          workflowVersionId: 'ver-1',
          status: 'COMPLETED',
        }).success,
      ).toBe(false);

      expect(
        ExecutionListQuerySchema.parse({
          workflowId: 'wf-1',
          status: 'PENDING',
          limit: '10',
        }),
      ).toEqual({
        workflowId: 'wf-1',
        status: 'PENDING',
        limit: 10,
      });

      expect(ExecutionListQuerySchema.safeParse({ status: 'UNKNOWN' }).success).toBe(false);
      expect(ExecutionEventListQuerySchema.parse({ nodeId: 'Analyze PR', limit: '5' })).toEqual({
        nodeId: 'Analyze PR',
        limit: 5,
      });

      expect(NodeExecutionListQuerySchema.parse({ status: 'COMPLETED', limit: '25' })).toEqual({
        status: 'COMPLETED',
        limit: 25,
      });
      expect(NodeExecutionListQuerySchema.safeParse({ status: 'INVALID' }).success).toBe(false);
    });
  });
});
