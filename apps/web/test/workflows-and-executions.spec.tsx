import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AuthUserDto,
  CreateExecutionResponseDto,
  ExecutionDetailDto,
  ExecutionEventDto,
  NodeExecutionSummaryDto,
  PublishWorkflowResponseDto,
  WorkflowDetailDto,
  WorkflowVersionDetailDto,
  WorkflowVersionSummaryDto,
  WorkspaceDto,
} from '@flowforge/contracts';
import ExecutionDetailPage from '../src/app/app/executions/[executionId]/page';
import WorkflowsPage from '../src/app/app/workflows/page';
import WorkflowDetailPage from '../src/app/app/workflows/[workflowId]/page';
import WorkflowVersionDetailPage from '../src/app/app/workflows/[workflowId]/versions/[versionId]/page';
import { ExecutionLaunchCard } from '../src/components/ExecutionLaunchCard';
import { FlowForgeApiClient, type FetchLike } from '../src/lib/api-client';
import { AuthProvider } from '../src/lib/auth-context';
import { buildStarterLinearWorkflowGraph } from '../src/lib/formatters';
import { WorkspaceProvider } from '../src/lib/workspace-context';

const mockPush = vi.fn();
const mockReplace = vi.fn();
let mockParams: Record<string, string> = {};

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
  }),
  useParams: () => mockParams,
}));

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

const USER_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const WORKFLOW_ID = '44444444-4444-4444-8444-444444444444';
const VERSION_1_ID = '66666666-6666-4666-8666-666666666661';
const EXECUTION_1_ID = '77777777-7777-4777-8777-777777777771';

const USER_FIXTURE: AuthUserDto = {
  id: USER_ID,
  email: 'ada@flowforge.dev',
  name: 'Ada Lovelace',
  createdAt: '2026-12-10T10:00:00.000Z',
};

function makeWorkspace(role: 'OWNER' | 'ADMIN' | 'MEMBER'): WorkspaceDto {
  return {
    id: WORKSPACE_ID,
    name: 'Core Platform',
    slug: 'core-platform',
    role,
    createdAt: '2026-12-10T10:05:00.000Z',
    updatedAt: '2026-12-10T10:05:00.000Z',
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Phase 3C Workflows, Immutable Versions & Executions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockParams = {};
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates workflows and enforces MEMBER read-only restrictions on WorkflowsPage', async () => {
    const user = userEvent.setup();
    const roleState: { role: 'OWNER' | 'MEMBER' } = { role: 'OWNER' };

    const createdWorkflow: WorkflowDetailDto = {
      id: WORKFLOW_ID,
      workspaceId: WORKSPACE_ID,
      name: 'Customer Intake Flow',
      description: 'Processes intake metadata',
      draftGraph: buildStarterLinearWorkflowGraph() as unknown as WorkflowDetailDto['draftGraph'],
      createdById: USER_ID,
      createdAt: '2026-12-10T11:00:00.000Z',
      updatedAt: '2026-12-10T11:00:00.000Z',
    };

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
      if (url.includes('/api/v1/workspaces?')) {
        return jsonResponse(200, {
          items: [makeWorkspace(roleState.role)],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (url.endsWith(`/api/v1/workspaces/${WORKSPACE_ID}/workflows?limit=20`)) {
        return jsonResponse(200, {
          items: [
            {
              id: WORKFLOW_ID,
              workspaceId: WORKSPACE_ID,
              name: 'Existing Flow',
              description: null,
              createdById: USER_ID,
              createdAt: '2026-12-10T10:30:00.000Z',
              updatedAt: '2026-12-10T10:30:00.000Z',
            },
          ],
          nextCursor: 'cursor-page-2',
          hasMore: true,
        });
      }
      if (url.endsWith(`/api/v1/workspaces/${WORKSPACE_ID}/workflows`) && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { name: string };
        return jsonResponse(201, { ...createdWorkflow, name: body.name });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const ownerClient = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    const { rerender } = render(
      <AuthProvider client={ownerClient}>
        <WorkspaceProvider>
          <WorkflowsPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    expect(await screen.findByText('Existing Flow')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load more workflows' })).toBeInTheDocument();

    await user.type(screen.getByLabelText('Workflow Name'), 'Customer Intake Flow');
    await user.click(screen.getByRole('button', { name: 'Create Workflow' }));

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith(`/app/workflows/${WORKFLOW_ID}`);
    });

    // MEMBER role cannot see or submit workflow creation
    roleState.role = 'MEMBER';
    const memberClient = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    rerender(
      <AuthProvider client={memberClient}>
        <WorkspaceProvider>
          <WorkflowsPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    expect(
      await screen.findByText(/Only OWNER or ADMIN members can create or edit workflow drafts\./),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create Workflow' })).not.toBeInTheDocument();
  });

  it('publishes workflow drafts to immutable snapshots, handles reuse, and renders version snapshot page', async () => {
    const user = userEvent.setup();
    const starterGraph = buildStarterLinearWorkflowGraph();
    mockParams = { workflowId: WORKFLOW_ID, versionId: VERSION_1_ID };

    const versionsStore: WorkflowVersionSummaryDto[] = [];
    let publishCallCount = 0;

    const workflowRecord: WorkflowDetailDto = {
      id: WORKFLOW_ID,
      workspaceId: WORKSPACE_ID,
      name: 'Order Pricing Pipeline',
      description: 'Deterministic transform',
      draftGraph: starterGraph as unknown as WorkflowDetailDto['draftGraph'],
      createdById: USER_ID,
      createdAt: '2026-12-10T11:00:00.000Z',
      updatedAt: '2026-12-10T11:00:00.000Z',
    };

    const versionDetail: WorkflowVersionDetailDto = {
      id: VERSION_1_ID,
      workflowId: WORKFLOW_ID,
      versionNumber: 1,
      definition: starterGraph as unknown as WorkflowVersionDetailDto['definition'],
      createdAt: '2026-12-10T11:05:00.000Z',
    };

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
      if (url.includes('/api/v1/workspaces?')) {
        return jsonResponse(200, {
          items: [makeWorkspace('OWNER')],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (
        url.endsWith(
          `/api/v1/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/versions/${VERSION_1_ID}`,
        )
      ) {
        return jsonResponse(200, {
          id: VERSION_1_ID,
          workflowId: WORKFLOW_ID,
          versionNumber: 1,
          definition: buildStarterLinearWorkflowGraph(),
          createdAt: '2026-12-10T11:05:00.000Z',
        });
      }
      if (url.endsWith(`/api/v1/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}`)) {
        return jsonResponse(200, workflowRecord);
      }
      if (
        url.includes(
          `/api/v1/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/versions/${VERSION_1_ID}`,
        )
      ) {
        return jsonResponse(200, versionDetail);
      }
      if (url.includes(`/api/v1/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/versions`)) {
        return jsonResponse(200, {
          items: versionsStore,
          nextCursor: null,
          hasMore: false,
        });
      }
      if (
        url.endsWith(`/api/v1/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/publish`) &&
        init?.method === 'POST'
      ) {
        publishCallCount += 1;
        if (publishCallCount === 1) {
          versionsStore.push({
            id: VERSION_1_ID,
            workflowId: WORKFLOW_ID,
            versionNumber: 1,
            createdAt: '2026-12-10T11:05:00.000Z',
          });
          const res: PublishWorkflowResponseDto = {
            status: 'created',
            workflowId: WORKFLOW_ID,
            workflowVersionId: VERSION_1_ID,
            versionNumber: 1,
            definition: versionDetail.definition,
            advisories: [],
            topologicalNodeIds: ['input_1', 'transform_1', 'output_1'],
            createdAt: '2026-12-10T11:05:00.000Z',
          };
          return jsonResponse(201, res);
        }
        const reused: PublishWorkflowResponseDto = {
          status: 'reused_latest',
          workflowId: WORKFLOW_ID,
          workflowVersionId: VERSION_1_ID,
          versionNumber: 1,
          definition: versionDetail.definition,
          advisories: [],
          topologicalNodeIds: ['input_1', 'transform_1', 'output_1'],
          createdAt: '2026-12-10T11:05:00.000Z',
        };
        return jsonResponse(200, reused);
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    const { rerender } = render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <WorkflowDetailPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    expect(await screen.findByText('Order Pricing Pipeline')).toBeInTheDocument();

    // First publish -> creates v1
    await user.click(screen.getByRole('button', { name: 'Publish Saved Draft' }));
    expect(await screen.findByText('Published new immutable version v1.')).toBeInTheDocument();

    // Re-publish unchanged draft -> reuses v1
    await user.click(screen.getByRole('button', { name: 'Publish Saved Draft' }));
    expect(
      await screen.findByText(/Draft matches latest published snapshot — reused existing v1\./),
    ).toBeInTheDocument();

    // Render immutable version detail route
    rerender(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <WorkflowVersionDetailPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    expect(await screen.findByText('Immutable Snapshot Guarantee')).toBeInTheDocument();
    expect(screen.getByText('Version v1')).toBeInTheDocument();
    expect(screen.getByText('input-1')).toBeInTheDocument();
    expect(screen.getByText('transform-1')).toBeInTheDocument();
    expect(screen.getByText('output-1')).toBeInTheDocument();
  });

  it('launches execution with mandatory Idempotency-Key (202), handles 409 conflict, and shows honest PENDING state & event timeline', async () => {
    const user = userEvent.setup();
    const sentKeys: string[] = [];
    mockParams = { executionId: EXECUTION_1_ID };

    const executionDetail: ExecutionDetailDto = {
      id: EXECUTION_1_ID,
      workspaceId: WORKSPACE_ID,
      workflowId: WORKFLOW_ID,
      workflowVersionId: VERSION_1_ID,
      triggerType: 'MANUAL',
      status: 'PENDING',
      input: { message: 'hello world' },
      output: null,
      error: null,
      startedAt: null,
      completedAt: null,
      createdAt: '2026-12-10T11:10:00.000Z',
    };

    const events: ExecutionEventDto[] = [
      {
        id: '88888888-8888-4888-8888-888888888881',
        executionId: EXECUTION_1_ID,
        sequence: 1,
        type: 'EXECUTION_CREATED',
        payload: { triggerType: 'MANUAL', workflowVersionId: VERSION_1_ID },
        createdAt: '2026-12-10T11:10:00.000Z',
      },
    ];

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
      if (url.includes('/api/v1/workspaces?')) {
        return jsonResponse(200, {
          items: [makeWorkspace('OWNER')],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (
        url.endsWith(
          `/api/v1/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/versions/${VERSION_1_ID}`,
        )
      ) {
        return jsonResponse(200, {
          id: VERSION_1_ID,
          workflowId: WORKFLOW_ID,
          versionNumber: 1,
          definition: buildStarterLinearWorkflowGraph(),
          createdAt: '2026-12-10T11:05:00.000Z',
        });
      }
      if (
        url.endsWith(`/api/v1/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/executions`) &&
        init?.method === 'POST'
      ) {
        const headers = new Headers(init.headers);
        const key = headers.get('Idempotency-Key');
        expect(key).toBeTruthy();
        sentKeys.push(key!);
        if (key === 'conflict-key-1') {
          return jsonResponse(409, {
            statusCode: 409,
            error: 'Conflict',
            message: 'Idempotency key already used for a different execution request.',
          });
        }
        const created: CreateExecutionResponseDto = {
          idempotencyStatus: 'created',
          outboxEventId: '99999999-9999-4999-8999-999999999999',
          execution: executionDetail,
        };
        return jsonResponse(202, created);
      }
      if (url.endsWith(`/api/v1/workspaces/${WORKSPACE_ID}/executions/${EXECUTION_1_ID}`)) {
        return jsonResponse(200, executionDetail);
      }
      if (url.includes(`/api/v1/workspaces/${WORKSPACE_ID}/executions/${EXECUTION_1_ID}/nodes`)) {
        return jsonResponse(200, {
          items: [],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (url.includes(`/api/v1/workspaces/${WORKSPACE_ID}/executions/${EXECUTION_1_ID}/events`)) {
        return jsonResponse(200, {
          items: events,
          nextCursor: null,
          hasMore: false,
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    const versions: WorkflowVersionSummaryDto[] = [
      {
        id: VERSION_1_ID,
        workflowId: WORKFLOW_ID,
        versionNumber: 1,
        createdAt: '2026-12-10T11:05:00.000Z',
      },
    ];

    const { rerender, unmount } = render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <ExecutionLaunchCard
            workspaceId={WORKSPACE_ID}
            workflowId={WORKFLOW_ID}
            versions={versions}
            defaultVersionId={VERSION_1_ID}
            initialInputJson='{"message":"hello world"}'
            canStart={true}
          />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    const idemInput = await screen.findByLabelText('Idempotency-Key Header (Required)');
    const initialKey = (idemInput as HTMLInputElement).value;
    expect(initialKey).toMatch(/^ui-/);

    // Changing input automatically rotates Idempotency-Key to protect against unintended payload mismatch
    const jsonTextarea = screen.getByLabelText('Execution Input JSON');
    await user.clear(jsonTextarea);
    await user.type(jsonTextarea, 'hello'); // first test invalid JSON validation
    await user.click(screen.getByRole('button', { name: 'Start Execution (HTTP 202)' }));
    expect(await screen.findByText('Execution input must be valid JSON.')).toBeInTheDocument();

    // Fix JSON & test 409 conflict with colliding Idempotency-Key
    await user.clear(jsonTextarea);
    await user.click(jsonTextarea);
    await user.paste('{"message":"hello world"}');
    await user.clear(idemInput);
    await user.type(idemInput, 'conflict-key-1');
    await user.click(screen.getByRole('button', { name: 'Start Execution (HTTP 202)' }));

    expect(
      await screen.findByText('Idempotency key already used for a different execution request.'),
    ).toBeInTheDocument();

    // Rotate key via "New Key" button and submit -> 202 Accepted
    await user.click(screen.getByRole('button', { name: 'New Key' }));
    const freshKey = (idemInput as HTMLInputElement).value;
    expect(freshKey).not.toBe('conflict-key-1');

    await user.click(screen.getByRole('button', { name: 'Start Execution (HTTP 202)' }));

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith(`/app/executions/${EXECUTION_1_ID}`);
    });
    expect(sentKeys).toEqual(['conflict-key-1', freshKey]);

    // Render ExecutionDetailPage and verify honest PENDING + outbox notice + event timeline
    rerender(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <ExecutionDetailPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    expect(
      await screen.findByText('Queued for Asynchronous Execution (PENDING)'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Waiting for the outbox relay and worker consumer/),
    ).toBeInTheDocument();
    expect(screen.getByText('No node checkpoints recorded yet')).toBeInTheDocument();
    expect(screen.getByText('#1 • EXECUTION_CREATED')).toBeInTheDocument();
    unmount();
  });

  it('polls non-terminal executions PENDING -> RUNNING -> COMPLETED, displays node checkpoints and output, and stops at COMPLETED', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockParams = { executionId: EXECUTION_1_ID };

    const states: Array<{
      detail: ExecutionDetailDto;
      nodes: NodeExecutionSummaryDto[];
      events: ExecutionEventDto[];
    }> = [
      {
        detail: {
          id: EXECUTION_1_ID,
          workspaceId: WORKSPACE_ID,
          workflowId: WORKFLOW_ID,
          workflowVersionId: VERSION_1_ID,
          triggerType: 'MANUAL',
          status: 'PENDING',
          input: { repoName: 'FlowForge', count: 3 },
          output: null,
          error: null,
          startedAt: null,
          completedAt: null,
          createdAt: '2026-12-19T09:00:00.000Z',
        },
        nodes: [],
        events: [],
      },
      {
        detail: {
          id: EXECUTION_1_ID,
          workspaceId: WORKSPACE_ID,
          workflowId: WORKFLOW_ID,
          workflowVersionId: VERSION_1_ID,
          triggerType: 'MANUAL',
          status: 'RUNNING',
          input: { repoName: 'FlowForge', count: 3 },
          output: null,
          error: null,
          startedAt: '2026-12-19T09:00:01.000Z',
          completedAt: null,
          createdAt: '2026-12-19T09:00:00.000Z',
        },
        nodes: [
          {
            id: 'node-exec-1',
            executionId: EXECUTION_1_ID,
            nodeId: 'input-1',
            nodeType: 'INPUT',
            status: 'COMPLETED',
            attempt: 1,
            startedAt: '2026-12-19T09:00:01.100Z',
            completedAt: '2026-12-19T09:00:01.200Z',
            createdAt: '2026-12-19T09:00:01.100Z',
            updatedAt: '2026-12-19T09:00:01.200Z',
          },
          {
            id: 'node-exec-2',
            executionId: EXECUTION_1_ID,
            nodeId: 'transform-1',
            nodeType: 'TRANSFORM',
            status: 'RUNNING',
            attempt: 1,
            startedAt: '2026-12-19T09:00:01.300Z',
            completedAt: null,
            createdAt: '2026-12-19T09:00:01.300Z',
            updatedAt: '2026-12-19T09:00:01.300Z',
          },
        ],
        events: [
          {
            id: 'evt-1',
            executionId: EXECUTION_1_ID,
            sequence: 1,
            type: 'EXECUTION_STARTED',
            payload: {},
            createdAt: '2026-12-19T09:00:01.000Z',
          },
        ],
      },
      {
        detail: {
          id: EXECUTION_1_ID,
          workspaceId: WORKSPACE_ID,
          workflowId: WORKFLOW_ID,
          workflowVersionId: VERSION_1_ID,
          triggerType: 'MANUAL',
          status: 'COMPLETED',
          input: { repoName: 'FlowForge', count: 3 },
          output: { finalScore: 42 },
          error: null,
          startedAt: '2026-12-19T09:00:01.000Z',
          completedAt: '2026-12-19T09:00:02.000Z',
          createdAt: '2026-12-19T09:00:00.000Z',
        },
        nodes: [
          {
            id: 'node-exec-1',
            executionId: EXECUTION_1_ID,
            nodeId: 'input-1',
            nodeType: 'INPUT',
            status: 'COMPLETED',
            attempt: 1,
            startedAt: '2026-12-19T09:00:01.100Z',
            completedAt: '2026-12-19T09:00:01.200Z',
            createdAt: '2026-12-19T09:00:01.100Z',
            updatedAt: '2026-12-19T09:00:01.200Z',
          },
          {
            id: 'node-exec-2',
            executionId: EXECUTION_1_ID,
            nodeId: 'transform-1',
            nodeType: 'TRANSFORM',
            status: 'COMPLETED',
            attempt: 1,
            startedAt: '2026-12-19T09:00:01.300Z',
            completedAt: '2026-12-19T09:00:01.500Z',
            createdAt: '2026-12-19T09:00:01.300Z',
            updatedAt: '2026-12-19T09:00:01.500Z',
          },
          {
            id: 'node-exec-3',
            executionId: EXECUTION_1_ID,
            nodeId: 'output-1',
            nodeType: 'OUTPUT',
            status: 'COMPLETED',
            attempt: 1,
            startedAt: '2026-12-19T09:00:01.600Z',
            completedAt: '2026-12-19T09:00:01.900Z',
            createdAt: '2026-12-19T09:00:01.600Z',
            updatedAt: '2026-12-19T09:00:01.900Z',
          },
        ],
        events: [
          {
            id: 'evt-1',
            executionId: EXECUTION_1_ID,
            sequence: 1,
            type: 'EXECUTION_STARTED',
            payload: {},
            createdAt: '2026-12-19T09:00:01.000Z',
          },
          {
            id: 'evt-2',
            executionId: EXECUTION_1_ID,
            sequence: 2,
            type: 'EXECUTION_COMPLETED',
            payload: {},
            createdAt: '2026-12-19T09:00:02.000Z',
          },
        ],
      },
    ];

    let pollCount = 0;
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
          items: [makeWorkspace('OWNER')],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (
        url.endsWith(
          `/api/v1/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/versions/${VERSION_1_ID}`,
        )
      ) {
        return jsonResponse(200, {
          id: VERSION_1_ID,
          workflowId: WORKFLOW_ID,
          versionNumber: 1,
          definition: buildStarterLinearWorkflowGraph(),
          createdAt: '2026-12-10T11:05:00.000Z',
        });
      }
      if (url.endsWith(`/api/v1/workspaces/${WORKSPACE_ID}/executions/${EXECUTION_1_ID}`)) {
        const snapshot = states[Math.min(pollCount, states.length - 1)]!;
        pollCount += 1;
        return jsonResponse(200, snapshot.detail);
      }
      if (url.includes(`/api/v1/workspaces/${WORKSPACE_ID}/executions/${EXECUTION_1_ID}/nodes`)) {
        const snapshot = states[Math.max(0, Math.min(pollCount - 1, states.length - 1))]!;
        return jsonResponse(200, {
          items: snapshot.nodes,
          nextCursor: null,
          hasMore: false,
        });
      }
      if (url.includes(`/api/v1/workspaces/${WORKSPACE_ID}/executions/${EXECUTION_1_ID}/events`)) {
        const snapshot = states[Math.max(0, Math.min(pollCount - 1, states.length - 1))]!;
        return jsonResponse(200, {
          items: snapshot.events,
          nextCursor: null,
          hasMore: false,
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    const { unmount } = render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <ExecutionDetailPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    expect(
      await screen.findByText('Queued for Asynchronous Execution (PENDING)'),
    ).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(await screen.findByText('Workflow Execution Running (RUNNING)')).toBeInTheDocument();
    expect(screen.getByText('input-1')).toBeInTheDocument();
    expect(screen.getByText('transform-1')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    expect(await screen.findByText('Execution Completed (COMPLETED)')).toBeInTheDocument();
    expect(screen.getByText('output-1')).toBeInTheDocument();
    expect(screen.getByText(/"finalScore": 42/)).toBeInTheDocument();
    expect(screen.getByText('#2 • EXECUTION_COMPLETED')).toBeInTheDocument();

    const callsAfterCompletion = pollCount;
    expect(callsAfterCompletion).toBe(3);

    // Terminal COMPLETED stops polling cleanly
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(pollCount).toBe(callsAfterCompletion);
    unmount();
  });

  it('stops polling on FAILED execution, cleans up polling timers on unmount, and renders terminal reload cleanly', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockParams = { executionId: EXECUTION_1_ID };

    let phase: 'pending_then_fail' | 'stay_pending' | 'reload_completed' = 'pending_then_fail';
    let detailFetchCount = 0;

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
          items: [makeWorkspace('OWNER')],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (
        url.endsWith(
          `/api/v1/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/versions/${VERSION_1_ID}`,
        )
      ) {
        return jsonResponse(200, {
          id: VERSION_1_ID,
          workflowId: WORKFLOW_ID,
          versionNumber: 1,
          definition: buildStarterLinearWorkflowGraph(),
          createdAt: '2026-12-10T11:05:00.000Z',
        });
      }
      if (url.endsWith(`/api/v1/workspaces/${WORKSPACE_ID}/executions/${EXECUTION_1_ID}`)) {
        detailFetchCount += 1;
        if (phase === 'reload_completed') {
          return jsonResponse(200, {
            id: EXECUTION_1_ID,
            workspaceId: WORKSPACE_ID,
            workflowId: WORKFLOW_ID,
            workflowVersionId: VERSION_1_ID,
            triggerType: 'MANUAL',
            status: 'COMPLETED',
            input: { value: 7 },
            output: { multiplied: 70 },
            error: null,
            startedAt: '2026-12-19T09:05:00.000Z',
            completedAt: '2026-12-19T09:05:01.000Z',
            createdAt: '2026-12-19T09:04:59.000Z',
          });
        }
        if (phase === 'pending_then_fail' && detailFetchCount >= 2) {
          return jsonResponse(200, {
            id: EXECUTION_1_ID,
            workspaceId: WORKSPACE_ID,
            workflowId: WORKFLOW_ID,
            workflowVersionId: VERSION_1_ID,
            triggerType: 'MANUAL',
            status: 'FAILED',
            input: { divisor: 0 },
            output: null,
            error: { code: 'TRANSFORM_EXECUTION_FAILED', message: 'Division by zero' },
            startedAt: '2026-12-19T09:05:00.000Z',
            completedAt: '2026-12-19T09:05:01.000Z',
            createdAt: '2026-12-19T09:04:59.000Z',
          });
        }
        return jsonResponse(200, {
          id: EXECUTION_1_ID,
          workspaceId: WORKSPACE_ID,
          workflowId: WORKFLOW_ID,
          workflowVersionId: VERSION_1_ID,
          triggerType: 'MANUAL',
          status: 'PENDING',
          input: { divisor: 0 },
          output: null,
          error: null,
          startedAt: null,
          completedAt: null,
          createdAt: '2026-12-19T09:04:59.000Z',
        });
      }
      if (url.includes(`/api/v1/workspaces/${WORKSPACE_ID}/executions/${EXECUTION_1_ID}/nodes`)) {
        return jsonResponse(200, {
          items:
            phase === 'reload_completed'
              ? [
                  {
                    id: 'node-reloaded',
                    executionId: EXECUTION_1_ID,
                    nodeId: 'output-1',
                    nodeType: 'OUTPUT',
                    status: 'COMPLETED',
                    attempt: 1,
                    startedAt: '2026-12-19T09:05:00.500Z',
                    completedAt: '2026-12-19T09:05:01.000Z',
                    createdAt: '2026-12-19T09:05:00.500Z',
                    updatedAt: '2026-12-19T09:05:01.000Z',
                  },
                ]
              : [],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (url.includes(`/api/v1/workspaces/${WORKSPACE_ID}/executions/${EXECUTION_1_ID}/events`)) {
        return jsonResponse(200, { items: [], nextCursor: null, hasMore: false });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    const first = render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <ExecutionDetailPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    expect(
      await screen.findByText('Queued for Asynchronous Execution (PENDING)'),
    ).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(await screen.findByText('Execution Failed (FAILED)')).toBeInTheDocument();
    expect(screen.getByText(/TRANSFORM_EXECUTION_FAILED/)).toBeInTheDocument();

    const failedPollCount = detailFetchCount;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(detailFetchCount).toBe(failedPollCount);
    first.unmount();

    // Verify active PENDING poll timer clears immediately on unmount
    phase = 'stay_pending';
    detailFetchCount = 0;
    const second = render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <ExecutionDetailPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );
    expect(
      await screen.findByText('Queued for Asynchronous Execution (PENDING)'),
    ).toBeInTheDocument();
    const countBeforeUnmount = detailFetchCount;
    second.unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(detailFetchCount).toBe(countBeforeUnmount);

    // Fresh page load reconstructs terminal COMPLETED state cleanly with 0 background polls
    phase = 'reload_completed';
    detailFetchCount = 0;
    const third = render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <ExecutionDetailPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );
    expect(await screen.findByText('Execution Completed (COMPLETED)')).toBeInTheDocument();
    expect(screen.getByText(/"multiplied": 70/)).toBeInTheDocument();
    expect(screen.getByText('output-1')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(detailFetchCount).toBe(1);
    third.unmount();
  });

  it('coordinates overlapping auto-poll and manual refresh without concurrent GETs and preserves expanded event pagination', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockParams = { executionId: EXECUTION_1_ID };

    let inFlightGets = 0;
    let maxConcurrentGets = 0;
    let detailCallCount = 0;
    let releaseDeferredPoll: (() => void) | null = null;
    let deferNextDetailPoll = false;
    let eventsCursorCalls: Array<string | null> = [];

    const makeEvent = (seq: number): ExecutionEventDto => ({
      id: `evt-${seq}`,
      executionId: EXECUTION_1_ID,
      sequence: seq,
      type: seq === 1 ? 'EXECUTION_STARTED' : 'NODE_ATTEMPT_COMPLETED',
      payload: { seq },
      createdAt: '2026-12-19T09:10:00.000Z',
    });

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
          items: [makeWorkspace('OWNER')],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (
        url.endsWith(
          `/api/v1/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/versions/${VERSION_1_ID}`,
        )
      ) {
        return jsonResponse(200, {
          id: VERSION_1_ID,
          workflowId: WORKFLOW_ID,
          versionNumber: 1,
          definition: buildStarterLinearWorkflowGraph(),
          createdAt: '2026-12-10T11:05:00.000Z',
        });
      }
      if (url.endsWith(`/api/v1/workspaces/${WORKSPACE_ID}/executions/${EXECUTION_1_ID}`)) {
        detailCallCount += 1;
        inFlightGets += 1;
        maxConcurrentGets = Math.max(maxConcurrentGets, inFlightGets);
        try {
          if (deferNextDetailPoll) {
            deferNextDetailPoll = false;
            await new Promise<void>((resolve) => {
              releaseDeferredPoll = resolve;
            });
          }
          return jsonResponse(200, {
            id: EXECUTION_1_ID,
            workspaceId: WORKSPACE_ID,
            workflowId: WORKFLOW_ID,
            workflowVersionId: VERSION_1_ID,
            triggerType: 'MANUAL',
            status: 'RUNNING',
            input: { step: 1 },
            output: null,
            error: null,
            startedAt: '2026-12-19T09:10:00.000Z',
            completedAt: null,
            createdAt: '2026-12-19T09:09:59.000Z',
          });
        } finally {
          inFlightGets -= 1;
        }
      }
      if (url.includes(`/api/v1/workspaces/${WORKSPACE_ID}/executions/${EXECUTION_1_ID}/nodes`)) {
        return jsonResponse(200, { items: [], nextCursor: null, hasMore: false });
      }
      if (url.includes(`/api/v1/workspaces/${WORKSPACE_ID}/executions/${EXECUTION_1_ID}/events`)) {
        const parsedUrl = new URL(url);
        const cursor = parsedUrl.searchParams.get('cursor');
        eventsCursorCalls.push(cursor);
        if (cursor === 'evt-1') {
          return jsonResponse(200, {
            items: [makeEvent(2)],
            nextCursor: 'evt-2',
            hasMore: true,
          });
        }
        return jsonResponse(200, {
          items: [makeEvent(1)],
          nextCursor: 'evt-1',
          hasMore: true,
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    const view = render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <ExecutionDetailPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    expect(await screen.findByText('Workflow Execution Running (RUNNING)')).toBeInTheDocument();
    expect(screen.getByText('#1 • EXECUTION_STARTED')).toBeInTheDocument();

    // Load page 2 of events -> expands event list (must not be wiped by auto-polling)
    const loadMoreBtn = screen.getByRole('button', { name: 'Load more events' });
    await act(async () => {
      loadMoreBtn.click();
    });
    expect(await screen.findByText('#2 • NODE_ATTEMPT_COMPLETED')).toBeInTheDocument();

    // Hold next auto-poll open, then trigger manual refresh while poll is still in flight
    deferNextDetailPoll = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(releaseDeferredPoll).not.toBeNull();
    const callsWhilePollBlocked = detailCallCount;

    const refreshBtn = screen.getByRole('button', { name: 'Refresh Status & Events' });
    await act(async () => {
      refreshBtn.click();
    });
    // Must NOT start a concurrent overlapping GET while poll is in flight
    expect(maxConcurrentGets).toBe(1);
    expect(detailCallCount).toBe(callsWhilePollBlocked);

    // Release blocked auto-poll -> queued manual refresh executes sequentially afterward
    eventsCursorCalls = [];
    await act(async () => {
      releaseDeferredPoll!();
      await vi.advanceTimersByTimeAsync(50);
    });
    await waitFor(() => {
      expect(detailCallCount).toBe(callsWhilePollBlocked + 1);
    });
    expect(maxConcurrentGets).toBe(1);
    // Manual refresh reset cleanly to page 1 (cursor = null)
    expect(eventsCursorCalls).toEqual([null]);

    // Load page 2 again, then run an auto-poll tick and verify #2 is preserved
    await act(async () => {
      screen.getByRole('button', { name: 'Load more events' }).click();
    });
    expect(await screen.findByText('#2 • NODE_ATTEMPT_COMPLETED')).toBeInTheDocument();
    eventsCursorCalls = [];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    // Expanded list with hasMore=true must NOT reset to page 1 during auto-poll
    expect(screen.getByText('#1 • EXECUTION_STARTED')).toBeInTheDocument();
    expect(screen.getByText('#2 • NODE_ATTEMPT_COMPLETED')).toBeInTheDocument();
    expect(eventsCursorCalls).toEqual([]);
    view.unmount();
  });
});
