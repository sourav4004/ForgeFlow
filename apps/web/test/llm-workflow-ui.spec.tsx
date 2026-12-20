import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ExecutionDetailDto } from '@flowforge/contracts';
import ExecutionDetailPage from '../src/app/app/executions/[executionId]/page';
import { WorkflowEditor } from '../src/components/editor/WorkflowEditor';
import { analyzeDraftValidation } from '../src/components/editor/graph-operations';
import { buildStarterLlmWorkflowGraph } from '../src/lib/formatters';

const mockGetExecution = vi.fn();
const mockListExecutionNodes = vi.fn();
const mockListExecutionEvents = vi.fn();

vi.mock('next/navigation', () => ({
  useParams: () => ({ executionId: '77777777-7777-4777-8777-777777777771' }),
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

vi.mock('../src/lib/auth-context', () => ({
  useAuth: () => ({
    apiClient: {
      getExecution: mockGetExecution,
      listExecutionNodes: mockListExecutionNodes,
      listExecutionEvents: mockListExecutionEvents,
    },
  }),
}));

vi.mock('../src/lib/workspace-context', () => ({
  useWorkspace: () => ({
    activeWorkspace: {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'AI Workspace',
      slug: 'ai-ws',
      role: 'OWNER',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    },
  }),
}));

describe('Phase 3D-B LLM Workflow Editor & Execution Result Views', () => {
  it('validates Starter Gemini LLM graph as publish-ready and linear-runtime-ready', () => {
    const graph = buildStarterLlmWorkflowGraph();
    const validation = analyzeDraftValidation(graph);
    expect(validation.structurallyValid).toBe(true);
    expect(validation.publishReady).toBe(true);
    expect(validation.phase3ALinearCompatible).toBe(true);
  });

  it('allows adding and configuring an LLM node with Gemini provider, system instruction, and maxTokens while keeping MEMBER read-only', () => {
    let current = buildStarterLlmWorkflowGraph();
    const onChangeGraph = vi.fn((next) => {
      if (next) current = next;
    });

    const { rerender } = render(
      <WorkflowEditor
        graph={current}
        readOnly={false}
        dirty={false}
        saving={false}
        onChangeGraph={onChangeGraph}
        onSaveDraft={async () => undefined}
        onClearDraft={async () => undefined}
      />,
    );

    expect(screen.getByRole('button', { name: '+ LLM' })).toBeInTheDocument();
    expect(screen.getByText('Linear Runtime Ready')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('canvas-node-llm-1'));
    expect(screen.getByLabelText('Provider')).toHaveValue('gemini');
    expect(screen.getByText(/GEMINI_MODEL/)).toBeInTheDocument();

    const sysInput = screen.getByLabelText(/System Instruction/i);
    fireEvent.change(sysInput, { target: { value: 'Answer in one line.' } });
    expect(onChangeGraph).toHaveBeenCalled();

    rerender(
      <WorkflowEditor
        graph={current}
        readOnly
        dirty={false}
        saving={false}
        onChangeGraph={onChangeGraph}
        onSaveDraft={async () => undefined}
        onClearDraft={async () => undefined}
      />,
    );
    expect(screen.queryByRole('button', { name: '+ LLM' })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/System Instruction/i)).toBeDisabled();
  });

  it('renders LLM response strictly as safe plain text with only returned token counts', async () => {
    const xssPayload = 'Safe reply <img src=x onerror=alert(1)>';
    const detail: ExecutionDetailDto = {
      id: '77777777-7777-4777-8777-777777777771',
      workspaceId: '22222222-2222-4222-8222-222222222222',
      workflowId: '44444444-4444-4444-8444-444444444444',
      workflowVersionId: '66666666-6666-4666-8666-666666666661',
      status: 'COMPLETED',
      triggerType: 'MANUAL',
      startedAt: '2026-12-19T10:00:00.000Z',
      completedAt: '2026-12-19T10:00:02.000Z',
      createdAt: '2026-12-19T10:00:00.000Z',
      input: { prompt: 'hi' },
      output: {
        answer: xssPayload,
        llm: {
          text: xssPayload,
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          status: 'completed',
          usage: {
            inputTokens: 12,
            outputTokens: 7,
          },
        },
      },
      error: null,
    };

    mockGetExecution.mockResolvedValue(detail);
    mockListExecutionNodes.mockResolvedValue({ items: [], nextCursor: null, hasMore: false });
    mockListExecutionEvents.mockResolvedValue({ items: [], nextCursor: null, hasMore: false });

    const { container } = render(<ExecutionDetailPage />);
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'LLM Generated Output' })).toBeInTheDocument();
    });

    expect(screen.getByText(xssPayload)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('provider: gemini')).toBeInTheDocument();
    expect(screen.getByText('model: gemini-2.5-flash')).toBeInTheDocument();
    expect(screen.getByText('Input tokens: 12')).toBeInTheDocument();
    expect(screen.getByText('Output tokens: 7')).toBeInTheDocument();
    expect(screen.queryByText(/Total tokens:/)).not.toBeInTheDocument();
  });

  it('renders an explicit ambiguous-outcome warning for LLM_OUTCOME_UNKNOWN failures', async () => {
    const detail: ExecutionDetailDto = {
      id: '77777777-7777-4777-8777-777777777771',
      workspaceId: '22222222-2222-4222-8222-222222222222',
      workflowId: '44444444-4444-4444-8444-444444444444',
      workflowVersionId: '66666666-6666-4666-8666-666666666661',
      status: 'FAILED',
      triggerType: 'MANUAL',
      startedAt: '2026-12-19T10:00:00.000Z',
      completedAt: '2026-12-19T10:00:02.000Z',
      createdAt: '2026-12-19T10:00:00.000Z',
      input: { prompt: 'hi' },
      output: null,
      error: {
        code: 'LLM_OUTCOME_UNKNOWN',
        message: 'Gemini request timed out.',
        retryable: false,
        details: { ambiguousOutcome: true },
      },
    };

    mockGetExecution.mockResolvedValue(detail);
    mockListExecutionNodes.mockResolvedValue({ items: [], nextCursor: null, hasMore: false });
    mockListExecutionEvents.mockResolvedValue({ items: [], nextCursor: null, hasMore: false });

    render(<ExecutionDetailPage />);
    await waitFor(() => {
      expect(
        screen.getByText('Ambiguous LLM Provider Outcome (Automatic Retry Disabled)'),
      ).toBeInTheDocument();
    });
    expect(screen.getByText(/avoid duplicate provider charges/i)).toBeInTheDocument();
  });
});
