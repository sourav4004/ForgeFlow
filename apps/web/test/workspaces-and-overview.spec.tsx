import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AuthUserDto,
  ExecutionListResponseDto,
  WorkflowListResponseDto,
  WorkspaceDto,
} from '@flowforge/contracts';
import OverviewDashboardPage from '../src/app/app/page';
import WorkspacesPage from '../src/app/app/workspaces/page';
import { FlowForgeApiClient, type FetchLike } from '../src/lib/api-client';
import { AuthProvider } from '../src/lib/auth-context';
import { WorkspaceProvider } from '../src/lib/workspace-context';

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const USER_FIXTURE: AuthUserDto = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'ada@flowforge.dev',
  name: 'Ada Lovelace',
  createdAt: '2026-12-10T10:00:00.000Z',
};

const WORKSPACE_1: WorkspaceDto = {
  id: '22222222-2222-4222-8222-222222222222',
  name: 'Core Platform',
  slug: 'core-platform',
  role: 'OWNER',
  createdAt: '2026-12-10T10:05:00.000Z',
  updatedAt: '2026-12-10T10:05:00.000Z',
};

const WORKSPACE_2: WorkspaceDto = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'Data Pipelines',
  slug: 'data-pipelines',
  role: 'OWNER',
  createdAt: '2026-12-11T10:05:00.000Z',
  updatedAt: '2026-12-11T10:05:00.000Z',
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Phase 3C Workspaces & Overview Dashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it('creates a workspace from empty state, switches workspace, and handles duplicate slug 409', async () => {
    const user = userEvent.setup();
    const workspaceStore: WorkspaceDto[] = [];

    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse(200, {
          accessToken: 'jwt-valid',
          tokenType: 'Bearer',
          expiresInSeconds: 900,
          user: USER_FIXTURE,
        });
      }

      if (url.includes('/api/v1/workspaces') && (!init?.method || init.method === 'GET')) {
        const wsDetailMatch = url.match(/\/api\/v1\/workspaces\/([^/?]+)$/);
        if (wsDetailMatch) {
          const found = workspaceStore.find((w) => w.id === wsDetailMatch[1]);
          return found
            ? jsonResponse(200, found)
            : jsonResponse(404, { statusCode: 404, error: 'Not Found', message: 'Not found' });
        }
        return jsonResponse(200, {
          items: workspaceStore,
          nextCursor: null,
          hasMore: false,
        });
      }

      if (url.endsWith('/api/v1/workspaces') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { name: string; slug: string };
        if (workspaceStore.some((w) => w.slug === body.slug)) {
          return jsonResponse(409, {
            statusCode: 409,
            error: 'Conflict',
            message: `Workspace slug "${body.slug}" is already taken.`,
          });
        }
        const nextWs =
          workspaceStore.length === 0
            ? { ...WORKSPACE_1, name: body.name, slug: body.slug }
            : { ...WORKSPACE_2, name: body.name, slug: body.slug };
        workspaceStore.push(nextWs);
        return jsonResponse(201, nextWs);
      }

      throw new Error(`Unexpected URL ${url}`);
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <WorkspacesPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    expect(await screen.findByText('No workspaces yet')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Workspace Name'), 'Core Platform');
    expect(screen.getByLabelText('Workspace Slug')).toHaveValue('core-platform');
    await user.click(screen.getByRole('button', { name: 'Create Workspace' }));

    expect(
      await screen.findByText('Workspace "Core Platform" (core-platform) created and selected.'),
    ).toBeInTheDocument();
    expect(window.localStorage.getItem('flowforge.selectedWorkspaceId')).toBe(WORKSPACE_1.id);

    // Duplicate slug should surface clean 409 Conflict without adding duplicate
    await user.type(screen.getByLabelText('Workspace Name'), 'Core Platform Duplicate');
    await user.clear(screen.getByLabelText('Workspace Slug'));
    await user.type(screen.getByLabelText('Workspace Slug'), 'core-platform');
    await user.click(screen.getByRole('button', { name: 'Create Workspace' }));

    expect(
      await screen.findByText('Workspace slug "core-platform" is already taken.'),
    ).toBeInTheDocument();

    // Create second workspace with unique slug
    await user.clear(screen.getByLabelText('Workspace Name'));
    await user.clear(screen.getByLabelText('Workspace Slug'));
    await user.type(screen.getByLabelText('Workspace Name'), 'Data Pipelines');
    await user.type(screen.getByLabelText('Workspace Slug'), 'data-pipelines');
    await user.click(screen.getByRole('button', { name: 'Create Workspace' }));

    await waitFor(() => {
      expect(window.localStorage.getItem('flowforge.selectedWorkspaceId')).toBe(WORKSPACE_2.id);
    });
  });

  it('displays accurate counts from live workspace, workflow, and execution endpoints without fake metrics', async () => {
    const workflowsPayload: WorkflowListResponseDto = {
      items: [
        {
          id: '44444444-4444-4444-8444-444444444441',
          workspaceId: WORKSPACE_1.id,
          name: 'Order Pricing Pipeline',
          description: 'Computes deterministic totals',
          createdById: USER_FIXTURE.id,
          createdAt: '2026-12-10T11:00:00.000Z',
          updatedAt: '2026-12-10T11:30:00.000Z',
        },
        {
          id: '44444444-4444-4444-8444-444444444442',
          workspaceId: WORKSPACE_1.id,
          name: 'Draft Onboarding Flow',
          description: null,
          createdById: USER_FIXTURE.id,
          createdAt: '2026-12-10T12:00:00.000Z',
          updatedAt: '2026-12-10T12:30:00.000Z',
        },
      ],
      nextCursor: null,
      hasMore: false,
    };

    const executionsPayload: ExecutionListResponseDto = {
      items: [
        {
          id: '55555555-5555-4555-8555-555555555551',
          workspaceId: WORKSPACE_1.id,
          workflowId: '44444444-4444-4444-8444-444444444441',
          workflowVersionId: '66666666-6666-4666-8666-666666666661',
          triggerType: 'MANUAL',
          status: 'PENDING',
          startedAt: null,
          completedAt: null,
          createdAt: '2026-12-10T13:00:00.000Z',
        },
        {
          id: '55555555-5555-4555-8555-555555555552',
          workspaceId: WORKSPACE_1.id,
          workflowId: '44444444-4444-4444-8444-444444444441',
          workflowVersionId: '66666666-6666-4666-8666-666666666661',
          triggerType: 'MANUAL',
          status: 'COMPLETED',
          startedAt: '2026-12-10T13:05:00.000Z',
          completedAt: '2026-12-10T13:05:02.000Z',
          createdAt: '2026-12-10T13:05:00.000Z',
        },
      ],
      nextCursor: null,
      hasMore: false,
    };

    const fetchMock = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse(200, {
          accessToken: 'jwt-valid',
          tokenType: 'Bearer',
          expiresInSeconds: 900,
          user: USER_FIXTURE,
        });
      }
      if (url.includes('/api/v1/workspaces?')) {
        return jsonResponse(200, {
          items: [{ ...WORKSPACE_1 }],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (url.endsWith(`/api/v1/workspaces/${WORKSPACE_1.id}`)) {
        return jsonResponse(200, WORKSPACE_1);
      }
      if (url.includes(`/api/v1/workspaces/${WORKSPACE_1.id}/workflows`)) {
        return jsonResponse(200, workflowsPayload);
      }
      if (url.includes(`/api/v1/workspaces/${WORKSPACE_1.id}/executions`)) {
        return jsonResponse(200, executionsPayload);
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <OverviewDashboardPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    expect(await screen.findByText('Order Pricing Pipeline')).toBeInTheDocument();
    expect(screen.getByText('Draft Onboarding Flow')).toBeInTheDocument();
    expect(screen.getByText('PENDING')).toBeInTheDocument();
    expect(screen.getByText('COMPLETED')).toBeInTheDocument();
    expect(screen.getAllByText('2').length).toBeGreaterThanOrEqual(2);
  });
});
