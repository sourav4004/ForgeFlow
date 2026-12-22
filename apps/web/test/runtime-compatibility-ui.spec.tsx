import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AuthUserDto,
  WorkflowGraph,
  WorkflowVersionSummaryDto,
  WorkspaceDto,
} from '@flowforge/contracts';
import { ExecutionLaunchCard } from '../src/components/ExecutionLaunchCard';
import { WorkflowEditor } from '../src/components/editor/WorkflowEditor';
import { FlowForgeApiClient, type FetchLike } from '../src/lib/api-client';
import { AuthProvider } from '../src/lib/auth-context';
import { buildStarterLinearWorkflowGraph } from '../src/lib/formatters';
import { WorkspaceProvider } from '../src/lib/workspace-context';

const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: vi.fn() }),
  useParams: () => ({}),
}));

const USER_FIXTURE: AuthUserDto = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'ada@flowforge.dev',
  name: 'Ada Lovelace',
  createdAt: '2026-12-20T10:00:00.000Z',
};

const WORKSPACE_FIXTURE: WorkspaceDto = {
  id: '22222222-2222-4222-8222-222222222222',
  name: 'Core',
  slug: 'core',
  role: 'OWNER',
  createdAt: '2026-12-20T10:00:00.000Z',
  updatedAt: '2026-12-20T10:00:00.000Z',
};

const WORKFLOW_ID = '44444444-4444-4444-8444-444444444444';
const VER_COMPATIBLE_ID = '66666666-6666-4666-8666-666666666601';
const VER_UNSUPPORTED_ID = '66666666-6666-4666-8666-666666666602';
const VER_ERROR_ID = '66666666-6666-4666-8666-666666666603';

function buildDoubleTransformGraph(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: { fields: [{ name: 'n', type: 'number', required: true }] },
      },
      {
        id: 'tx-1',
        type: 'TRANSFORM',
        position: { x: 200, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'a',
              operator: 'add',
              left: { type: 'reference', reference: { source: 'input', field: 'n', path: [] } },
              right: { type: 'literal', value: 1 },
            },
          ],
        },
      },
      {
        id: 'tx-2',
        type: 'TRANSFORM',
        position: { x: 400, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'b',
              operator: 'multiply',
              left: {
                type: 'reference',
                reference: { source: 'node_output', nodeId: 'tx-1', path: ['a'] },
              },
              right: { type: 'literal', value: 2 },
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 600, y: 0 },
        config: {
          payloadMapping: {
            b: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-2', path: ['b'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'input-1', target: 'tx-1' },
      { id: 'e2', source: 'tx-1', target: 'tx-2' },
      { id: 'e3', source: 'tx-2', target: 'output-1' },
    ],
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Phase 3D-B.1 Frontend Runtime Compatibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it('distinguishes Publish Ready + Runtime Unsupported in WorkflowEditor without blocking editing or publishing', () => {
    render(
      <WorkflowEditor
        graph={buildDoubleTransformGraph()}
        readOnly={false}
        dirty={false}
        saving={false}
        onChangeGraph={() => undefined}
        onSaveDraft={async () => undefined}
        onClearDraft={async () => undefined}
      />,
    );

    expect(screen.getByText('Publish Ready')).toBeInTheDocument();
    expect(screen.getByText('Runtime Unsupported')).toBeInTheDocument();
    expect(
      screen.getByText(/Runtime Unsupported \(Draft can still be saved and published\)/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/UNSUPPORTED_WORKFLOW_SHAPE/)).toBeInTheDocument();
  });

  it('evaluates compatibility strictly from the selected published version, disables unsupported versions, updates on switch, and handles HTTP 422 and replay statuses honestly', async () => {
    const user = userEvent.setup();
    let return422Once = true;

    const versions: WorkflowVersionSummaryDto[] = [
      {
        id: VER_COMPATIBLE_ID,
        workflowId: WORKFLOW_ID,
        versionNumber: 1,
        createdAt: '2026-12-20T10:00:00.000Z',
      },
      {
        id: VER_UNSUPPORTED_ID,
        workflowId: WORKFLOW_ID,
        versionNumber: 2,
        createdAt: '2026-12-20T11:00:00.000Z',
      },
      {
        id: VER_ERROR_ID,
        workflowId: WORKFLOW_ID,
        versionNumber: 3,
        createdAt: '2026-12-20T12:00:00.000Z',
      },
    ];

    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/auth/refresh')) {
        return jsonResponse(200, {
          accessToken: 'tok-valid',
          tokenType: 'Bearer',
          expiresInSeconds: 900,
          user: USER_FIXTURE,
        });
      }
      if (url.includes('/workspaces?')) {
        return jsonResponse(200, {
          items: [WORKSPACE_FIXTURE],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (url.endsWith(`/versions/${VER_COMPATIBLE_ID}`)) {
        return jsonResponse(200, {
          id: VER_COMPATIBLE_ID,
          workflowId: WORKFLOW_ID,
          versionNumber: 1,
          definition: buildStarterLinearWorkflowGraph(),
          createdAt: '2026-12-20T10:00:00.000Z',
        });
      }
      if (url.endsWith(`/versions/${VER_UNSUPPORTED_ID}`)) {
        return jsonResponse(200, {
          id: VER_UNSUPPORTED_ID,
          workflowId: WORKFLOW_ID,
          versionNumber: 2,
          definition: buildDoubleTransformGraph(),
          createdAt: '2026-12-20T11:00:00.000Z',
        });
      }
      if (url.endsWith(`/versions/${VER_ERROR_ID}`)) {
        return jsonResponse(500, {
          statusCode: 500,
          error: 'Internal Server Error',
          message: 'Version lookup temporarily failed.',
        });
      }
      if (url.endsWith('/executions') && init?.method === 'POST') {
        if (return422Once) {
          return422Once = false;
          return jsonResponse(422, {
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'WORKFLOW_RUNTIME_UNSUPPORTED',
            message: 'Backend rejected unsupported version.',
            issues: [{ path: ['nodes'], message: 'Multiple TRANSFORM nodes are unsupported.' }],
          });
        }
        return jsonResponse(202, {
          idempotencyStatus: 'reused_existing',
          outboxEventId: 'evt-existing',
          execution: {
            id: 'exec-completed-1',
            workspaceId: WORKSPACE_FIXTURE.id,
            workflowId: WORKFLOW_ID,
            workflowVersionId: VER_COMPATIBLE_ID,
            status: 'COMPLETED',
            triggerType: 'MANUAL',
            input: {},
            output: { ok: true },
            error: null,
            startedAt: '2026-12-20T10:01:00.000Z',
            completedAt: '2026-12-20T10:01:02.000Z',
            createdAt: '2026-12-20T10:00:59.000Z',
          },
        });
      }
      return jsonResponse(404, { message: 'Not found' });
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <ExecutionLaunchCard
            workspaceId={WORKSPACE_FIXTURE.id}
            workflowId={WORKFLOW_ID}
            versions={versions}
            defaultVersionId={VER_UNSUPPORTED_ID}
            initialInputJson="{}"
            canStart={true}
          />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    const submitBtn = await screen.findByRole('button', { name: 'Start Execution (HTTP 202)' });

    // v2 is published yet unsupported -> button disabled + warning visible
    await waitFor(() => {
      expect(screen.getByText('Runtime Unsupported')).toBeInTheDocument();
      expect(submitBtn).toBeDisabled();
    });

    // Switch to v3 (version lookup fails) -> button stays disabled + error shown
    await user.selectOptions(
      screen.getByLabelText('Target Published Version (Immutable)'),
      VER_ERROR_ID,
    );
    await waitFor(() => {
      expect(screen.getByText('Compatibility Check Failed')).toBeInTheDocument();
      expect(screen.getByText('Version lookup temporarily failed.')).toBeInTheDocument();
      expect(submitBtn).toBeDisabled();
    });

    // Switch to v1 (compatible) -> button enabled
    await user.selectOptions(
      screen.getByLabelText('Target Published Version (Immutable)'),
      VER_COMPATIBLE_ID,
    );
    await waitFor(() => {
      expect(screen.getByText('Runtime Compatible')).toBeInTheDocument();
      expect(submitBtn).toBeEnabled();
    });

    // First submit returns HTTP 422 -> displays error code & details cleanly
    await user.click(submitBtn);
    await waitFor(() => {
      expect(screen.getByText('[WORKFLOW_RUNTIME_UNSUPPORTED]')).toBeInTheDocument();
      expect(screen.getByText('Backend rejected unsupported version.')).toBeInTheDocument();
    });

    // Second submit returns idempotent COMPLETED execution -> displays COMPLETED, never hardcoded PENDING
    await user.click(submitBtn);
    await waitFor(() => {
      expect(screen.getByText(/status: COMPLETED/)).toBeInTheDocument();
      expect(screen.getByText(/reused_existing/)).toBeInTheDocument();
    });
  });

  it('retries failed compatibility checks without clearing successful cache entries, submitting automatically, losing inputs, or accepting stale responses', async () => {
    const user = userEvent.setup();
    const versionCalls: Record<string, number> = {};
    let v3Attempt = 0;
    let createExecutionCalls = 0;
    let resolveDeferredV3: ((res: Response) => void) | null = null;

    const versions: WorkflowVersionSummaryDto[] = [
      {
        id: VER_COMPATIBLE_ID,
        workflowId: WORKFLOW_ID,
        versionNumber: 1,
        createdAt: '2026-12-20T10:00:00.000Z',
      },
      {
        id: VER_ERROR_ID,
        workflowId: WORKFLOW_ID,
        versionNumber: 3,
        createdAt: '2026-12-20T12:00:00.000Z',
      },
    ];

    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/auth/refresh')) {
        return jsonResponse(200, {
          accessToken: 'tok-valid',
          tokenType: 'Bearer',
          expiresInSeconds: 900,
          user: USER_FIXTURE,
        });
      }
      if (url.includes('/workspaces?')) {
        return jsonResponse(200, {
          items: [WORKSPACE_FIXTURE],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (url.endsWith(`/versions/${VER_COMPATIBLE_ID}`)) {
        versionCalls[VER_COMPATIBLE_ID] = (versionCalls[VER_COMPATIBLE_ID] ?? 0) + 1;
        return jsonResponse(200, {
          id: VER_COMPATIBLE_ID,
          workflowId: WORKFLOW_ID,
          versionNumber: 1,
          definition: buildStarterLinearWorkflowGraph(),
          createdAt: '2026-12-20T10:00:00.000Z',
        });
      }
      if (url.endsWith(`/versions/${VER_ERROR_ID}`)) {
        versionCalls[VER_ERROR_ID] = (versionCalls[VER_ERROR_ID] ?? 0) + 1;
        v3Attempt += 1;
        if (v3Attempt === 1) {
          return jsonResponse(503, {
            statusCode: 503,
            error: 'Service Unavailable',
            message: 'Temporary lookup outage.',
          });
        }
        if (v3Attempt === 2) {
          return new Promise<Response>((resolve) => {
            resolveDeferredV3 = resolve;
          });
        }
        return jsonResponse(200, {
          id: VER_ERROR_ID,
          workflowId: WORKFLOW_ID,
          versionNumber: 3,
          definition: buildStarterLinearWorkflowGraph(),
          createdAt: '2026-12-20T12:00:00.000Z',
        });
      }
      if (url.endsWith('/executions') && init?.method === 'POST') {
        createExecutionCalls += 1;
        return jsonResponse(500, { message: 'Should not auto-submit.' });
      }
      return jsonResponse(404, { message: 'Not found' });
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <ExecutionLaunchCard
            workspaceId={WORKSPACE_FIXTURE.id}
            workflowId={WORKFLOW_ID}
            versions={versions}
            defaultVersionId={VER_COMPATIBLE_ID}
            initialInputJson='{"initial": true}'
            canStart={true}
          />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    const submitBtn = await screen.findByRole('button', { name: 'Start Execution (HTTP 202)' });
    const versionSelect = screen.getByLabelText('Target Published Version (Immutable)');

    // Load v1 once and cache it as compatible
    await waitFor(() => {
      expect(screen.getByText('Runtime Compatible')).toBeInTheDocument();
      expect(submitBtn).toBeEnabled();
    });
    expect(versionCalls[VER_COMPATIBLE_ID]).toBe(1);

    // Switch to v3 -> fails once (no auto-retry)
    await user.selectOptions(versionSelect, VER_ERROR_ID);
    await waitFor(() => {
      expect(screen.getByText('Compatibility Check Failed')).toBeInTheDocument();
      expect(screen.getByText('Temporary lookup outage.')).toBeInTheDocument();
      expect(submitBtn).toBeDisabled();
    });
    expect(versionCalls[VER_ERROR_ID]).toBe(1);

    // Enter custom input and custom idempotency key on v3
    const inputBox = screen.getByLabelText('Execution Input JSON');
    const idemInput = screen.getByLabelText('Idempotency-Key Header (Required)');
    await user.clear(inputBox);
    fireEvent.change(inputBox, { target: { value: '{"custom": 42}' } });
    await user.clear(idemInput);
    await user.type(idemInput, 'custom-retry-key-123');

    // Rapid double click on Retry must trigger only a single request for v3 (attempt 2)
    const retryBtn = screen.getByRole('button', { name: 'Retry Compatibility Check' });
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(screen.getByText('Checking Runtime Compatibility...')).toBeInTheDocument();
      expect(submitBtn).toBeDisabled();
    });
    expect(versionCalls[VER_ERROR_ID]).toBe(2);

    // Switch back to v1 BEFORE v3 attempt 2 settles -> v1 must stay cached (no re-fetch!)
    await user.selectOptions(versionSelect, VER_COMPATIBLE_ID);
    await waitFor(() => {
      expect(screen.getByText('Runtime Compatible')).toBeInTheDocument();
      expect(submitBtn).toBeEnabled();
    });
    expect(versionCalls[VER_COMPATIBLE_ID]).toBe(1);

    // Resolve stale v3 attempt 2 as incompatible -> must NOT overwrite active v1 view
    expect(resolveDeferredV3).not.toBeNull();
    resolveDeferredV3!(
      jsonResponse(200, {
        id: VER_ERROR_ID,
        workflowId: WORKFLOW_ID,
        versionNumber: 3,
        definition: buildDoubleTransformGraph(),
        createdAt: '2026-12-20T12:00:00.000Z',
      }),
    );
    await waitFor(() => {
      expect(screen.getByText('Runtime Compatible')).toBeInTheDocument();
      expect(submitBtn).toBeEnabled();
    });

    // Switch back to v3 -> attempt 3 succeeds with Runtime Compatible and zero stale incompatible result
    await user.selectOptions(versionSelect, VER_ERROR_ID);
    await waitFor(() => {
      expect(screen.getByText('Runtime Compatible')).toBeInTheDocument();
      expect(submitBtn).toBeEnabled();
    });
    expect(versionCalls[VER_ERROR_ID]).toBe(3);

    // Switching back to v3 loads attempt 3 cleanly; input JSON stays preserved and zero auto-POST occurred
    expect((inputBox as HTMLTextAreaElement).value).toBe('{"custom": 42}');
    expect(createExecutionCalls).toBe(0);
  });

  it('preserves exact Idempotency-Key and input JSON across an in-place retry recovery on the same version', async () => {
    const user = userEvent.setup();
    let v3Attempt = 0;
    let createExecutionCalls = 0;

    const versions: WorkflowVersionSummaryDto[] = [
      {
        id: VER_ERROR_ID,
        workflowId: WORKFLOW_ID,
        versionNumber: 3,
        createdAt: '2026-12-20T12:00:00.000Z',
      },
    ];

    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/auth/refresh')) {
        return jsonResponse(200, {
          accessToken: 'tok-valid',
          tokenType: 'Bearer',
          expiresInSeconds: 900,
          user: USER_FIXTURE,
        });
      }
      if (url.includes('/workspaces?')) {
        return jsonResponse(200, {
          items: [WORKSPACE_FIXTURE],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (url.endsWith(`/versions/${VER_ERROR_ID}`)) {
        v3Attempt += 1;
        if (v3Attempt === 1) {
          return jsonResponse(500, {
            statusCode: 500,
            error: 'Internal Server Error',
            message: 'Temporary check failure.',
          });
        }
        return jsonResponse(200, {
          id: VER_ERROR_ID,
          workflowId: WORKFLOW_ID,
          versionNumber: 3,
          definition: buildStarterLinearWorkflowGraph(),
          createdAt: '2026-12-20T12:00:00.000Z',
        });
      }
      if (url.endsWith('/executions') && init?.method === 'POST') {
        createExecutionCalls += 1;
        return jsonResponse(500, { message: 'Should not auto-submit.' });
      }
      return jsonResponse(404, { message: 'Not found' });
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });

    render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <ExecutionLaunchCard
            workspaceId={WORKSPACE_FIXTURE.id}
            workflowId={WORKFLOW_ID}
            versions={versions}
            defaultVersionId={VER_ERROR_ID}
            initialInputJson='{"step": "ok"}'
            canStart={true}
          />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    const submitBtn = await screen.findByRole('button', { name: 'Start Execution (HTTP 202)' });
    await waitFor(() => {
      expect(screen.getByText('Compatibility Check Failed')).toBeInTheDocument();
      expect(submitBtn).toBeDisabled();
    });

    const inputBox = screen.getByLabelText('Execution Input JSON');
    const idemInput = screen.getByLabelText('Idempotency-Key Header (Required)');
    await user.clear(idemInput);
    await user.type(idemInput, 'keep-this-idem-key-99');

    await user.click(screen.getByRole('button', { name: 'Retry Compatibility Check' }));

    await waitFor(() => {
      expect(screen.getByText('Runtime Compatible')).toBeInTheDocument();
      expect(submitBtn).toBeEnabled();
    });
    expect(v3Attempt).toBe(2);
    expect((inputBox as HTMLTextAreaElement).value).toBe('{"step": "ok"}');
    expect((idemInput as HTMLInputElement).value).toBe('keep-this-idem-key-99');
    expect(createExecutionCalls).toBe(0);
  });
});
