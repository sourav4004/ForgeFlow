import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AuthUserDto,
  DocumentSummaryDto,
  DocumentUploadResponseDto,
  WorkspaceDto,
} from '@flowforge/contracts';
import DocumentsPage from '../src/app/app/documents/page';
import { FlowForgeApiClient, type FetchLike } from '../src/lib/api-client';
import { AuthProvider } from '../src/lib/auth-context';
import { useWorkspace, WorkspaceProvider } from '../src/lib/workspace-context';

function WorkspaceSwitcherHarness() {
  const { workspaces, selectWorkspace } = useWorkspace();
  return (
    <div>
      {workspaces.map((ws) => (
        <button key={ws.id} type="button" onClick={() => selectWorkspace(ws.id)}>
          Switch to {ws.name}
        </button>
      ))}
    </div>
  );
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useParams: () => ({}),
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

const USER_FIXTURE: AuthUserDto = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'ada@flowforge.dev',
  name: 'Ada Lovelace',
  createdAt: '2026-12-20T10:00:00.000Z',
};

function makeWorkspace(id: string, name: string, role: 'OWNER' | 'ADMIN' | 'MEMBER'): WorkspaceDto {
  return {
    id,
    name,
    slug: name.toLowerCase().replace(/\s+/g, '-'),
    role,
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
  };
}

function makeDoc(overrides: Partial<DocumentSummaryDto> = {}): DocumentSummaryDto {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    workspaceId: 'ws-a',
    uploadedById: USER_FIXTURE.id,
    displayName: 'Architecture Guide',
    originalFilename: 'architecture.md',
    mimeType: 'text/markdown',
    fileSizeBytes: 512,
    sha256: 'a'.repeat(64),
    status: 'PENDING_INGESTION',
    pageCount: null,
    extractedCharacterCount: null,
    chunkCount: 0,
    embeddingModel: null,
    embeddingDimensions: null,
    parserVersion: null,
    failureCode: null,
    failureMessage: null,
    createdAt: '2026-12-20T10:05:00.000Z',
    updatedAt: '2026-12-20T10:05:00.000Z',
    completedAt: null,
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

it('authenticates document upload, library and detail reads with the current access token', async () => {
  const fetchImpl = vi.fn<FetchLike>(async (input, init) => {
    if (String(input).endsWith('/auth/refresh')) {
      return jsonResponse(200, {
        accessToken: 'test-access',
        tokenType: 'Bearer',
        expiresInSeconds: 900,
        user: USER_FIXTURE,
      });
    }
    if (new Headers(init?.headers).get('Authorization') !== 'Bearer test-access') {
      return jsonResponse(401, { message: 'Authentication required' });
    }
    if (init?.method === 'POST')
      return jsonResponse(202, { document: makeDoc(), outboxEventId: 'outbox' });
    if (String(input).endsWith('/documents'))
      return jsonResponse(200, { items: [makeDoc()], nextCursor: null, hasMore: false });
    return jsonResponse(200, makeDoc());
  });
  const client = new FlowForgeApiClient({ fetchImpl });
  const upload = await client.uploadDocument('ws-a', new File(['paper'], 'paper.md'));
  const library = await client.listDocuments('ws-a');
  const document = await client.getDocument('ws-a', upload.document.id);
  expect(library.items).toContainEqual(document);
});

function renderWithProviders(client: FlowForgeApiClient) {
  return render(
    <AuthProvider client={client}>
      <WorkspaceProvider>
        <DocumentsPage />
      </WorkspaceProvider>
    </AuthProvider>,
  );
}

function authRefreshResponse(): Response {
  return jsonResponse(200, {
    accessToken: 'tok-test',
    tokenType: 'Bearer',
    expiresInSeconds: 900,
    user: USER_FIXTURE,
  });
}

describe('Phase 3E-A DocumentsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uploads a valid document, shows validation errors for unsupported files, and renders statuses cleanly', async () => {
    const user = userEvent.setup({ applyAccept: false });
    const docs: DocumentSummaryDto[] = [
      makeDoc({
        id: 'doc-failed',
        displayName: 'Scanned Scan',
        originalFilename: 'scan.pdf',
        mimeType: 'application/pdf',
        status: 'FAILED',
        failureCode: 'OCR_NOT_SUPPORTED',
        failureMessage: 'PDF contains no extractable text layer.',
      }),
    ];

    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/auth/refresh')) {
        return authRefreshResponse();
      }
      if (url.includes('/workspaces') && !url.includes('/documents')) {
        return jsonResponse(200, {
          items: [makeWorkspace('ws-a', 'Alpha', 'OWNER')],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (url.includes('/documents') && (!init?.method || init.method === 'GET')) {
        return jsonResponse(200, { items: docs, nextCursor: null, hasMore: false });
      }
      if (url.includes('/documents') && init?.method === 'POST') {
        expect(init.body).toBeInstanceOf(FormData);
        const created = makeDoc({
          id: 'doc-new',
          displayName: 'Security Notes',
          originalFilename: 'notes.md',
          status: 'PENDING_INGESTION',
        });
        docs.unshift(created);
        const response: DocumentUploadResponseDto = {
          document: created,
          outboxEventId: 'evt-1',
        };
        return jsonResponse(202, response);
      }
      return jsonResponse(404, { message: 'Not found' });
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });
    renderWithProviders(client);

    await waitFor(() => {
      expect(screen.getByText('Scanned Scan')).toBeInTheDocument();
      expect(screen.getByText(/OCR_NOT_SUPPORTED/)).toBeInTheDocument();
    });

    // Reject unsupported extension client-side
    const fileInput = screen.getByLabelText(/Document File/i) as HTMLInputElement;
    const badFile = new File(['console.log(1)'], 'script.js', { type: 'text/javascript' });
    await user.upload(fileInput, badFile);
    await user.click(screen.getByRole('button', { name: /Upload & Queue Ingestion/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Only \.pdf, \.txt, and \.md/i);
    });

    // Upload valid Markdown file
    const mdFile = new File(['# Hello\nWorld'], 'notes.md', { type: 'text/markdown' });
    await user.upload(fileInput, mdFile);
    await user.type(screen.getByLabelText(/Display Name/i), 'Security Notes');
    await user.click(screen.getByRole('button', { name: /Upload & Queue Ingestion/i }));

    await waitFor(() => {
      expect(screen.getByText('Security Notes')).toBeInTheDocument();
      expect(screen.getByText('PENDING_INGESTION')).toBeInTheDocument();
    });
  });

  it('hides upload form for MEMBER role (read-only)', async () => {
    const fetchMock = vi.fn<FetchLike>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/auth/refresh')) {
        return authRefreshResponse();
      }
      if (url.includes('/documents')) {
        return jsonResponse(200, {
          items: [makeDoc({ status: 'READY', chunkCount: 4 })],
          nextCursor: null,
          hasMore: false,
        });
      }
      return jsonResponse(200, {
        items: [makeWorkspace('ws-a', 'Alpha', 'MEMBER')],
        nextCursor: null,
        hasMore: false,
      });
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });
    renderWithProviders(client);

    await waitFor(() => {
      expect(screen.getByText('Architecture Guide')).toBeInTheDocument();
      expect(screen.getByText('READY')).toBeInTheDocument();
      expect(screen.getByText(/read-only/i)).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /Upload & Queue Ingestion/i })).toBeNull();
  });

  it('polls non-terminal documents and stops polling once terminal READY status is reached', async () => {
    vi.useFakeTimers();
    let pollCount = 0;

    const fetchMock = vi.fn<FetchLike>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/auth/refresh')) {
        return authRefreshResponse();
      }
      if (!url.includes('/documents')) {
        return jsonResponse(200, {
          items: [makeWorkspace('ws-a', 'Alpha', 'OWNER')],
          nextCursor: null,
          hasMore: false,
        });
      }
      pollCount += 1;
      const status = pollCount === 1 ? 'PROCESSING' : 'READY';
      return jsonResponse(200, {
        items: [makeDoc({ status, chunkCount: status === 'READY' ? 3 : 0 })],
        nextCursor: null,
        hasMore: false,
      });
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });
    renderWithProviders(client);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(pollCount).toBe(1);
    expect(screen.getByText('PROCESSING')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(pollCount).toBe(2);
    expect(screen.getByText('READY')).toBeInTheDocument();

    // Wait further — polling MUST have stopped on READY
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(pollCount).toBe(2);
  });

  it('isolates workspaces deterministically across pending switches, late successes/failures, and rapid A -> B -> A switching', async () => {
    const wsA = makeWorkspace('ws-a', 'Alpha', 'OWNER');
    const wsB = makeWorkspace('ws-b', 'Beta', 'OWNER');
    const deferredA1 = createDeferred<Response>();
    const deferredB1 = createDeferred<Response>();
    const deferredA2 = createDeferred<Response>();
    const signals: Array<{ id: string; signal?: AbortSignal | null | undefined }> = [];
    let aCalls = 0;

    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/auth/refresh')) return authRefreshResponse();
      if (!url.includes('/documents')) {
        return jsonResponse(200, { items: [wsA, wsB], nextCursor: null, hasMore: false });
      }
      if (url.includes('/ws-a/documents')) {
        aCalls += 1;
        signals.push({ id: `A${aCalls}`, signal: init?.signal });
        return aCalls === 1 ? deferredA1.promise : deferredA2.promise;
      }
      if (url.includes('/ws-b/documents')) {
        signals.push({ id: 'B1', signal: init?.signal });
        return deferredB1.promise;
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
          <WorkspaceSwitcherHarness />
          <DocumentsPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    // Wait for A1 request to start (pending)
    await waitFor(() => {
      expect(signals.some((s) => s.id === 'A1')).toBe(true);
    });

    // Switch A -> B before A1 resolves; A1 must be aborted and B1 started immediately
    fireEvent.click(screen.getByRole('button', { name: 'Switch to Beta' }));
    await waitFor(() => {
      expect(signals.some((s) => s.id === 'B1')).toBe(true);
    });
    expect(signals.find((s) => s.id === 'A1')?.signal?.aborted).toBe(true);

    // Resolve B1 BEFORE A1
    await act(async () => {
      deferredB1.resolve(
        jsonResponse(200, {
          items: [makeDoc({ id: 'doc-b', workspaceId: 'ws-b', displayName: 'Beta Spec' })],
          nextCursor: null,
          hasMore: false,
        }),
      );
      await deferredB1.promise;
    });
    await waitFor(() => {
      expect(screen.getByText('Beta Spec')).toBeInTheDocument();
    });

    // Late A1 success MUST be ignored and never replace Beta Spec
    await act(async () => {
      deferredA1.resolve(
        jsonResponse(200, {
          items: [makeDoc({ id: 'doc-a-old', workspaceId: 'ws-a', displayName: 'Alpha Old' })],
          nextCursor: null,
          hasMore: false,
        }),
      );
      await deferredA1.promise;
    });
    expect(screen.getByText('Beta Spec')).toBeInTheDocument();
    expect(screen.queryByText('Alpha Old')).toBeNull();

    // Switch back B -> A (A2 starts); resolve A2 cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Switch to Alpha' }));
    await waitFor(() => {
      expect(signals.some((s) => s.id === 'A2')).toBe(true);
      expect(screen.queryByText('Beta Spec')).toBeNull();
    });
    await act(async () => {
      deferredA2.resolve(
        jsonResponse(200, {
          items: [makeDoc({ id: 'doc-a-new', workspaceId: 'ws-a', displayName: 'Alpha Fresh' })],
          nextCursor: null,
          hasMore: false,
        }),
      );
      await deferredA2.promise;
    });
    await waitFor(() => {
      expect(screen.getByText('Alpha Fresh')).toBeInTheDocument();
    });
  });

  it('ignores late failures from previous workspace, isolates in-flight uploads across switch, and handles error + Refresh retry', async () => {
    const wsA = makeWorkspace('ws-a', 'Alpha', 'OWNER');
    const wsB = makeWorkspace('ws-b', 'Beta', 'OWNER');
    const deferredAFail = createDeferred<Response>();
    const deferredAUpload = createDeferred<Response>();
    let bAttempts = 0;

    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/auth/refresh')) return authRefreshResponse();
      if (!url.includes('/documents')) {
        return jsonResponse(200, { items: [wsA, wsB], nextCursor: null, hasMore: false });
      }
      if (url.includes('/ws-a/documents') && init?.method === 'POST') {
        return deferredAUpload.promise;
      }
      if (url.includes('/ws-a/documents')) {
        return deferredAFail.promise;
      }
      if (url.includes('/ws-b/documents')) {
        bAttempts += 1;
        if (bAttempts === 1) {
          return jsonResponse(200, {
            items: [makeDoc({ id: 'doc-b1', workspaceId: 'ws-b', displayName: 'Beta One' })],
            nextCursor: null,
            hasMore: false,
          });
        }
        if (bAttempts === 2) {
          return jsonResponse(500, { message: 'Temporary Beta list outage' });
        }
        return jsonResponse(200, {
          items: [makeDoc({ id: 'doc-b2', workspaceId: 'ws-b', displayName: 'Beta Recovered' })],
          nextCursor: null,
          hasMore: false,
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
          <WorkspaceSwitcherHarness />
          <DocumentsPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText(/Document File/i)).toBeInTheDocument();
    });

    // Start upload in Workspace A while list A is still pending
    const fileInput = screen.getByLabelText(/Document File/i) as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: { files: [new File(['hello'], 'alpha.txt', { type: 'text/plain' })] },
    });
    fireEvent.click(screen.getByRole('button', { name: /Upload & Queue Ingestion/i }));

    // Immediately switch to Workspace B
    fireEvent.click(screen.getByRole('button', { name: 'Switch to Beta' }));
    await waitFor(() => {
      expect(screen.getByText('Beta One')).toBeInTheDocument();
    });

    // Late A list failure AND late A upload success MUST NOT pollute Workspace B
    await act(async () => {
      deferredAFail.reject(new Error('Alpha boom'));
      deferredAUpload.resolve(
        jsonResponse(202, {
          document: makeDoc({ id: 'doc-a-up', workspaceId: 'ws-a', displayName: 'Alpha Uploaded' }),
          outboxEventId: 'evt-a-up',
        }),
      );
      await deferredAUpload.promise;
    });
    expect(screen.getByText('Beta One')).toBeInTheDocument();
    expect(screen.queryByText('Alpha Uploaded')).toBeNull();
    expect(screen.queryByText(/Alpha boom/)).toBeNull();
    expect(screen.queryByText(/Accepted "Alpha Uploaded"/)).toBeNull();

    // Refresh triggers error -> then Refresh retry recovers cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(screen.getByText('Temporary Beta list outage')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(screen.getByText('Beta Recovered')).toBeInTheDocument();
      expect(screen.queryByText('Temporary Beta list outage')).toBeNull();
    });
  });

  it('aborts active polling on workspace switch and unmount without cross-workspace updates', async () => {
    vi.useFakeTimers();
    const wsA = makeWorkspace('ws-a', 'Alpha', 'OWNER');
    const wsB = makeWorkspace('ws-b', 'Beta', 'OWNER');
    let aListCalls = 0;
    let bListCalls = 0;
    const pollSignals: AbortSignal[] = [];

    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/auth/refresh')) return authRefreshResponse();
      if (!url.includes('/documents')) {
        return jsonResponse(200, { items: [wsA, wsB], nextCursor: null, hasMore: false });
      }
      if (url.includes('/ws-a/documents')) {
        aListCalls += 1;
        if (init?.signal) pollSignals.push(init.signal);
        return jsonResponse(200, {
          items: [
            makeDoc({
              id: 'doc-a-proc',
              workspaceId: 'ws-a',
              displayName: 'Alpha Polling',
              status: 'PROCESSING',
            }),
          ],
          nextCursor: null,
          hasMore: false,
        });
      }
      bListCalls += 1;
      return jsonResponse(200, {
        items: [
          makeDoc({
            id: 'doc-b-ready',
            workspaceId: 'ws-b',
            displayName: 'Beta Ready',
            status: 'READY',
          }),
        ],
        nextCursor: null,
        hasMore: false,
      });
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });
    const view = render(
      <AuthProvider client={client}>
        <WorkspaceProvider>
          <WorkspaceSwitcherHarness />
          <DocumentsPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(aListCalls).toBe(1);
    expect(screen.getByText('Alpha Polling')).toBeInTheDocument();

    // Switch to Beta (READY doc) -> Alpha polling timer MUST stop immediately
    fireEvent.click(screen.getByRole('button', { name: 'Switch to Beta' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(bListCalls).toBe(1);
    expect(screen.getByText('Beta Ready')).toBeInTheDocument();
    expect(screen.queryByText('Alpha Polling')).toBeNull();

    // Advancing timers must trigger zero additional Alpha polls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(aListCalls).toBe(1);
    expect(bListCalls).toBe(1);

    // Unmount cleanly cancels pending timers/signals
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(pollSignals.every((s) => s.aborted)).toBe(true);
  });

  it('preserves a newly accepted HTTP 202 upload when an earlier pending GET resolves empty in the same workspace (R6)', async () => {
    const initialGetDeferred = createDeferred<Response>();
    let initialGetSignal: AbortSignal | null | undefined;
    let getCount = 0;

    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/auth/refresh')) return authRefreshResponse();
      if (!url.includes('/documents')) {
        return jsonResponse(200, {
          items: [makeWorkspace('ws-a', 'Alpha', 'OWNER')],
          nextCursor: null,
          hasMore: false,
        });
      }
      if (init?.method === 'POST') {
        return jsonResponse(202, {
          document: makeDoc({
            id: 'doc-uploaded',
            workspaceId: 'ws-a',
            displayName: 'Fresh Upload',
            status: 'PENDING_INGESTION',
          }),
          outboxEventId: 'evt-up',
        });
      }
      getCount += 1;
      initialGetSignal = init?.signal;
      return initialGetDeferred.promise;
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });
    renderWithProviders(client);

    await waitFor(() => {
      expect(getCount).toBe(1);
    });

    // Upload completes with 202 while initial GET is still pending
    const fileInput = screen.getByLabelText(/Document File/i) as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: { files: [new File(['fresh content'], 'fresh.txt', { type: 'text/plain' })] },
    });
    fireEvent.click(screen.getByRole('button', { name: /Upload & Queue Ingestion/i }));

    await waitFor(() => {
      expect(screen.getByText('Fresh Upload')).toBeInTheDocument();
    });
    expect(initialGetSignal?.aborted).toBe(true);

    // Late empty GET resolves -> MUST NOT erase Fresh Upload
    await act(async () => {
      initialGetDeferred.resolve(
        jsonResponse(200, { items: [], nextCursor: null, hasMore: false }),
      );
      await initialGetDeferred.promise;
    });
    expect(screen.getByText('Fresh Upload')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh' })).not.toBeDisabled();
  });

  it('prevents an overlapping background poll from invalidating a manual Refresh or stranding loading=true (R6)', async () => {
    vi.useFakeTimers();
    const manualRefreshDeferred = createDeferred<Response>();
    let getCalls = 0;

    const fetchMock = vi.fn<FetchLike>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/auth/refresh')) return authRefreshResponse();
      if (!url.includes('/documents')) {
        return jsonResponse(200, {
          items: [makeWorkspace('ws-a', 'Alpha', 'OWNER')],
          nextCursor: null,
          hasMore: false,
        });
      }
      getCalls += 1;
      if (getCalls === 1) {
        return jsonResponse(200, {
          items: [
            makeDoc({
              id: 'doc-proc',
              workspaceId: 'ws-a',
              displayName: 'Processing Doc',
              status: 'PROCESSING',
            }),
          ],
          nextCursor: null,
          hasMore: false,
        });
      }
      return manualRefreshDeferred.promise;
    });

    const client = new FlowForgeApiClient({
      baseUrl: 'http://api.test/api/v1',
      fetchImpl: fetchMock,
    });
    renderWithProviders(client);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(getCalls).toBe(1);
    expect(screen.getByText('Processing Doc')).toBeInTheDocument();

    // Start manual Refresh (GET #2 stays pending)
    const refreshBtn = screen.getByRole('button', { name: 'Refresh' });
    fireEvent.click(refreshBtn);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(getCalls).toBe(2);
    expect(screen.getByRole('button', { name: 'Refreshing...' })).toBeDisabled();

    // Advance well past poll delay (1500ms) while manual Refresh is still pending -> MUST NOT start overlapping poll
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(getCalls).toBe(2);

    // Resolve manual Refresh -> Refresh button settles back to enabled and renders updated doc
    await act(async () => {
      manualRefreshDeferred.resolve(
        jsonResponse(200, {
          items: [
            makeDoc({
              id: 'doc-proc',
              workspaceId: 'ws-a',
              displayName: 'Processing Doc',
              status: 'READY',
              chunkCount: 7,
            }),
          ],
          nextCursor: null,
          hasMore: false,
        }),
      );
      await manualRefreshDeferred.promise;
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(screen.getByRole('button', { name: 'Refresh' })).not.toBeDisabled();
    expect(screen.getByText('READY')).toBeInTheDocument();
  });
});
