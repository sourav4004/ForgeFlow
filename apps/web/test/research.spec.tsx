import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, it, expect } from 'vitest';
import type {
  AgentRunDto,
  AgentStepDto,
  AgentCitationDto,
  ConversationDetailDto,
  DocumentSummaryDto,
} from '@flowforge/contracts';
import { FlowForgeApiClient, type FetchLike } from '../src/lib/api-client';
import { AuthProvider } from '../src/lib/auth-context';
import { WorkspaceProvider } from '../src/lib/workspace-context';
import ResearchPage from '../src/app/app/research/page';

const date = '2026-12-30T13:00:00Z';
const workspace = {
  id: 'ws',
  name: 'Lab',
  slug: 'lab',
  role: 'OWNER',
  createdAt: date,
  updatedAt: date,
};
const conversation = { id: 'thread', title: 'Methods', createdAt: date, updatedAt: date };
const run: AgentRunDto = {
  id: 'run',
  status: 'RUNNING',
  conversationId: 'thread',
  createdAt: date,
  completedAt: null,
  documentIds: ['a', 'b'],
  stopReason: null,
  mode: 'demo',
};
const citation: AgentCitationDto = {
  sourceId: 'source-2',
  chunkId: 'chunk',
  documentId: 'b',
  documentDisplayName: 'Beta',
  pageNumber: 4,
  chunkIndex: 1,
  contentHash: 'a'.repeat(64),
};
const step: AgentStepDto = {
  id: 'step',
  ordinal: 1,
  kind: 'TOOL',
  status: 'COMPLETED',
  toolName: 'workspace_search',
  summary: 'Searched selected papers',
  resultCount: 3,
  durationMs: 120,
  createdAt: date,
};
const doc: DocumentSummaryDto = {
  id: 'a',
  displayName: 'Alpha',
  status: 'READY',
  workspaceId: 'ws',
  uploadedById: 'actor',
  originalFilename: 'alpha.pdf',
  mimeType: 'application/pdf',
  fileSizeBytes: 1500,
  sha256: '0'.repeat(64),
  pageCount: 4,
  extractedCharacterCount: 200,
  chunkCount: 1,
  embeddingModel: 'embedding',
  embeddingDimensions: 768,
  parserVersion: 'test',
  failureCode: null,
  failureMessage: null,
  createdAt: date,
  updatedAt: date,
  completedAt: date,
};
const docs = [
  doc,
  { ...doc, id: 'b', displayName: 'Beta' },
  { ...doc, id: 'c', displayName: 'Gamma', status: 'PROCESSING' },
  { ...doc, id: 'd', displayName: 'Delta', status: 'FAILED' },
  { ...doc, id: 'e', displayName: 'Foreign', workspaceId: 'other' },
];
const page = { nextCursor: null, hasMore: false };
const json = (data: unknown, status = 200) => Response.json(data, { status });

function server() {
  const state = {
    latest: run,
    admissions: [] as { key: string | null; body: unknown }[],
    history: false,
    transient: false,
    finish: false,
    deny: false,
    pageNumber: 4,
    answer:
      '## Findings\n**Different methods** [source-2]\n<img src=x onerror=alert()> [bad](javascript:alert())',
  };
  const fetchImpl: FetchLike = async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/api/v1', '');
    if (path === '/auth/refresh')
      return json({
        accessToken: 'test',
        tokenType: 'Bearer',
        expiresInSeconds: 900,
        user: { id: 'actor', name: 'Ada', email: 'ada@example.com', createdAt: date },
      });
    const headers = new Headers(init?.headers);
    if (headers.get('Authorization') !== 'Bearer test') return json({}, 401);
    if (path === '/workspaces')
      return json({ ...page, items: [workspace, { ...workspace, id: 'other', name: 'Other' }] });
    if (path === '/workspaces/other/conversations' || path === '/workspaces/other/documents')
      return json({ ...page, items: [], mode: 'demo' });
    if (path === '/workspaces/ws/documents') return json({ ...page, items: docs });
    if (path === '/workspaces/ws/conversations')
      return json({ ...page, items: state.history ? [conversation] : [], mode: 'demo' });
    if (path === '/workspaces/ws/conversations/thread') {
      const detail: ConversationDetailDto = {
        ...page,
        conversation,
        latestRun: state.latest,
        messages: [
          {
            id: 'm',
            role: 'USER',
            content: 'Compare the methods',
            runId: 'run',
            citations: [],
            createdAt: date,
          },
          ...(state.latest.status === 'COMPLETED'
            ? [
                {
                  id: 'answer',
                  role: 'ASSISTANT' as const,
                  content: state.answer,
                  runId: 'run',
                  citations: [citation],
                  createdAt: date,
                },
              ]
            : []),
        ],
      };
      return json(detail);
    }
    if (path === '/workspaces/ws/agent-runs' && init?.method === 'POST') {
      state.admissions.push({
        key: headers.get('Idempotency-Key'),
        body: JSON.parse(String(init.body)),
      });
      if (state.transient) return json({ message: 'private debug detail' }, 503);
      state.history = true;
      state.latest = run;
      return json(run, 202);
    }
    if (path === '/workspaces/ws/agent-runs/run') {
      if (state.finish)
        state.latest = { ...run, status: 'COMPLETED', completedAt: date, stopReason: 'ANSWERED' };
      return json(state.latest);
    }
    if (path === '/workspaces/ws/agent-runs/run/steps') return json({ ...page, items: [step] });
    if (path === '/workspaces/ws/agent-runs/run/cancel' && init?.method === 'POST') {
      state.latest = { ...run, status: 'CANCELLED', completedAt: date, stopReason: 'CANCELLED' };
      return json(state.latest);
    }
    if (path === '/workspaces/ws/agent-runs/run/sources/source-2')
      return state.deny
        ? json({ message: 'internal metadata' }, 403)
        : json({
            ...citation,
            pageNumber: state.pageNumber,
            startOffset: 30,
            endOffset: 50,
            content: 'Randomized allocation',
          });
    return json({}, 404);
  };
  const mount = () =>
    render(
      <AuthProvider
        client={new FlowForgeApiClient({ baseUrl: 'http://api.test/api/v1', fetchImpl })}
      >
        <WorkspaceProvider>
          <ResearchPage />
        </WorkspaceProvider>
      </AuthProvider>,
    );
  return { state, mount };
}

// jsdom supplies the open attribute but does not yet implement the two modal methods.
HTMLDialogElement.prototype.showModal ??= function () {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function () {
  this.open = false;
};

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const question = () => screen.getByRole('textbox', { name: 'Research question' });

async function compose() {
  await screen.findByText('Demo mode');
  fireEvent.change(question(), { target: { value: 'Compare the methods' } });
  expect(button('Send question')).toBeDisabled();
  fireEvent.click(button('Select documents'));
  fireEvent.click(await screen.findByRole('checkbox', { name: /Alpha/ }));
  fireEvent.click(screen.getByRole('checkbox', { name: /Beta/ }));
  expect(screen.getByRole('checkbox', { name: /Gamma/ })).toBeDisabled();
  expect(screen.getByRole('checkbox', { name: /Delta/ })).toBeDisabled();
  expect(screen.queryByText('Foreign')).toBeNull();
  fireEvent.click(button('Done'));
}

it('limits questions to chosen ready documents and restores the running thread and cancellation after reload', async () => {
  const { mount, state } = server();
  const view = mount();
  await compose();
  fireEvent.click(button('Send question'));
  await screen.findByRole('button', { name: 'Cancel research' });
  expect(state.admissions).toEqual([
    { key: expect.any(String), body: { question: 'Compare the methods', documentIds: ['a', 'b'] } },
  ]);
  view.unmount();
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel research' }));
  expect(await screen.findByText('Research cancelled')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Cancel research' })).toBeNull();
  fireEvent.change(question(), { target: { value: 'What changed?' } });
  fireEvent.click(button('Send question'));
  await waitFor(() =>
    expect(state.admissions[1]?.body).toEqual({
      question: 'What changed?',
      documentIds: ['a', 'b'],
      conversationId: 'thread',
    }),
  );
});

it('polls to completion, renders safe Markdown and resolves only the authorized passage on demand', async () => {
  const { mount, state } = server();
  state.history = true;
  state.finish = true;
  const { container } = mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Methods' }));
  expect(
    await screen.findByRole('heading', { name: 'Findings' }, { timeout: 4000 }),
  ).toBeInTheDocument();
  expect(container.querySelector('strong')?.textContent).toBe('Different methods');
  expect(container.querySelector('img, a[href^="javascript:"]')).toBeNull();
  expect(await screen.findByText('workspace_search')).toBeInTheDocument();
  expect(screen.getByText('3 results')).toBeInTheDocument();
  expect(screen.queryByText('Randomized allocation')).toBeNull();
  fireEvent.click(button('Citation 2'));
  expect(await screen.findByText('Randomized allocation')).toBeInTheDocument();
  expect(screen.getByRole('dialog')).toHaveTextContent(/Page 4/i);
  fireEvent.click(button('Close'));
  state.deny = true;
  fireEvent.click(button('Citation 2'));
  expect(await screen.findByRole('alert')).toHaveTextContent(/passage/i);
  expect(screen.queryByText('Randomized allocation')).toBeNull();
  expect(screen.queryByText('internal metadata')).toBeNull();
});

it('rejects a changed page even if the document and chunk IDs match', async () => {
  const { mount, state } = server();
  state.history = true;
  state.finish = true;
  state.pageNumber = 5;
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Methods' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Citation 2' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/passage/i);
  expect(screen.queryByText('Randomized allocation')).toBeNull();
});

it('turns demo comparison topic labels into headings and leaves unverified labels inert', async () => {
  const { mount, state } = server();
  state.history = true;
  state.finish = true;
  state.answer =
    '**Methodologies**\n\n**Beta** — randomized [source-2]. Bibliography [2]. [source-99]';
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Methods' }));
  expect(await screen.findByRole('heading', { name: 'Methodologies' })).toBeInTheDocument();
  expect(button('Citation 2')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Citation 99' })).toBeNull();
  fireEvent.click(button('New conversation'));
  expect(question()).toHaveValue('');
  expect(button('Send question')).toBeDisabled();
  expect(screen.queryByRole('heading', { name: 'Methodologies' })).toBeNull();
});

it.each([
  ['OUTCOME_UNKNOWN', 'OUTCOME_UNKNOWN', /may have processed/i],
  ['FAILED', 'PROVIDER_UNAVAILABLE', /provider is unavailable/i],
  ['FAILED', 'PROVIDER_ERROR', /provider could not complete/i],
] as const)(
  'restores %s (%s) without replay and accepts an intentional new request',
  async (status, stopReason, guidance) => {
    const { mount, state } = server();
    state.history = true;
    state.latest = { ...run, status, stopReason, completedAt: date };
    window.sessionStorage.setItem('forgeflow.thread.v1:actor:ws', 'thread');
    mount();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(guidance);
    expect(alert).toHaveTextContent(/send a new request/i);
    if (status === 'OUTCOME_UNKNOWN')
      expect(alert).toHaveTextContent(/not be retried automatically/i);
    expect(screen.getByText('Demo mode')).toBeInTheDocument();
    expect(screen.getByText('Compare the methods')).toBeInTheDocument();
    expect(screen.queryByText('Research complete')).toBeNull();
    expect(question()).toHaveValue('');
    expect(button('Send question')).toBeDisabled();
    await screen.findByRole('button', { name: 'Remove Alpha' });
    fireEvent.change(question(), { target: { value: 'Compare the methods' } });
    expect(state.admissions).toHaveLength(0);
    fireEvent.click(button('Send question'));
    await screen.findByRole('button', { name: 'Cancel research' });
    expect(state.admissions).toEqual([
      {
        key: expect.any(String),
        body: {
          question: 'Compare the methods',
          documentIds: ['a', 'b'],
          conversationId: 'thread',
        },
      },
    ]);
  },
);

it('retains the draft and key after ambiguous admission, blocks double submit, and clears state on workspace switch', async () => {
  const { mount, state } = server();
  state.transient = true;
  mount();
  await compose();
  const form = question().closest('form')!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  await screen.findByRole('alert');
  expect(screen.queryByText('private debug detail')).toBeNull();
  expect(question()).toHaveValue('Compare the methods');
  expect(state.admissions).toHaveLength(1);
  state.transient = false;
  fireEvent.click(button('Send question'));
  await screen.findByRole('button', { name: 'Cancel research' });
  expect(state.admissions[0]?.key).toBeTruthy();
  expect(state.admissions[1]?.key).toBe(state.admissions[0]?.key);
  fireEvent.change(screen.getByRole('combobox', { name: 'Active workspace' }), {
    target: { value: 'other' },
  });
  expect(screen.queryByText('Compare the methods')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Cancel research' })).toBeNull();
  expect(button('Send question')).toBeDisabled();
});
