'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { CreateWorkflowRequestSchema, type WorkflowSummaryDto } from '@flowforge/contracts';
import { EmptyState, ErrorAlert, LoadingState, StatusBadge } from '../../../components/ui';
import { useAuth } from '../../../lib/auth-context';
import { ApiClientError } from '../../../lib/errors';
import {
  buildStarterLinearWorkflowGraph,
  buildStarterLlmWorkflowGraph,
  formatDateTime,
  formatShortId,
} from '../../../lib/formatters';
import { useWorkspace } from '../../../lib/workspace-context';

type DraftTemplateOption = 'starter_linear' | 'starter_llm' | 'empty_canvas' | 'null_draft';

export default function WorkflowsPage() {
  const router = useRouter();
  const { apiClient } = useAuth();
  const { activeWorkspace, canMutate, loading: workspacesLoading } = useWorkspace();

  const [workflows, setWorkflows] = useState<readonly WorkflowSummaryDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<unknown>(null);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [template, setTemplate] = useState<DraftTemplateOption>('starter_linear');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<unknown>(null);

  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(() => {
        if (!activeWorkspace) {
          return null;
        }
        if (active) {
          setLoading(true);
          setListError(null);
        }
        return apiClient.listWorkflows(activeWorkspace.id, { limit: 20 });
      })
      .then((response) => {
        if (!active) return;
        if (!response) {
          setWorkflows([]);
          setNextCursor(null);
          setHasMore(false);
          return;
        }
        setWorkflows(response.items);
        setNextCursor(response.nextCursor);
        setHasMore(response.hasMore);
      })
      .catch((err) => {
        if (active) {
          setListError(err);
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [apiClient, activeWorkspace, refreshTick]);

  const handleLoadMore = async () => {
    if (!activeWorkspace || !nextCursor) {
      return;
    }
    setLoadingMore(true);
    setListError(null);
    try {
      const response = await apiClient.listWorkflows(activeWorkspace.id, {
        limit: 20,
        cursor: nextCursor,
      });
      setWorkflows((prev) => [...prev, ...response.items]);
      setNextCursor(response.nextCursor);
      setHasMore(response.hasMore);
    } catch (err) {
      setListError(err);
    } finally {
      setLoadingMore(false);
    }
  };

  const handleCreateWorkflow = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!activeWorkspace) {
      return;
    }

    setCreateError(null);
    const draftGraph =
      template === 'starter_linear'
        ? buildStarterLinearWorkflowGraph()
        : template === 'starter_llm'
          ? buildStarterLlmWorkflowGraph()
          : template === 'empty_canvas'
            ? { nodes: [], edges: [] }
            : null;

    const payload = {
      name,
      ...(description.trim().length > 0 ? { description } : {}),
      draftGraph,
    };

    const parsed = CreateWorkflowRequestSchema.safeParse(payload);
    if (!parsed.success) {
      setCreateError(
        new ApiClientError(
          400,
          'Validation Failed',
          'Please fix workflow creation validation errors.',
          parsed.error.issues.map((issue) => ({
            path: issue.path.filter(
              (s): s is string | number => typeof s === 'string' || typeof s === 'number',
            ),
            message: issue.message,
          })),
        ),
      );
      return;
    }

    setCreating(true);
    try {
      const created = await apiClient.createWorkflow(activeWorkspace.id, parsed.data);
      router.push(`/app/workflows/${created.id}`);
    } catch (err) {
      setCreateError(err);
    } finally {
      setCreating(false);
    }
  };

  if (workspacesLoading) {
    return <LoadingState message="Loading active workspace..." />;
  }

  if (!activeWorkspace) {
    return (
      <EmptyState
        title="Select or create a workspace first"
        description="Workflows belong strictly to a workspace."
        action={
          <Link href="/app/workspaces" className="ff-btn ff-btn-primary">
            Go to Workspaces
          </Link>
        }
      />
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <div className="ff-page-header">
        <div>
          <h1 className="ff-page-title">Workflows</h1>
          <p className="ff-page-subtitle">
            Workspace <strong style={{ color: 'var(--ff-text)' }}>{activeWorkspace.name}</strong>{' '}
            &bull; <StatusBadge label={activeWorkspace.role} />
          </p>
        </div>

        <button
          type="button"
          className="ff-btn ff-btn-sm"
          onClick={() => setRefreshTick((n) => n + 1)}
          disabled={loading}
        >
          {loading ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

      <ErrorAlert error={listError} title="Failed to load workflows" />

      <div className="ff-grid-two" style={{ alignItems: 'start' }}>
        <section className="ff-card">
          <div className="ff-card-header">
            <h2 className="ff-card-title">Workspace Workflows</h2>
            <span className="ff-badge">
              {workflows.length}
              {hasMore ? '+' : ''}
            </span>
          </div>

          {loading && workflows.length === 0 ? (
            <LoadingState message="Loading workflows..." />
          ) : workflows.length === 0 ? (
            <EmptyState
              title="No workflows in this workspace"
              description={
                canMutate
                  ? 'Create a workflow using the form to begin authoring its graph.'
                  : 'Ask a workspace OWNER or ADMIN to create workflows.'
              }
            />
          ) : (
            <>
              <div className="ff-table-wrap">
                <table className="ff-table">
                  <thead>
                    <tr>
                      <th>Workflow</th>
                      <th>Updated</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {workflows.map((wf) => (
                      <tr key={wf.id}>
                        <td>
                          <Link
                            href={`/app/workflows/${wf.id}`}
                            style={{ fontWeight: 600, color: 'var(--ff-accent-text)' }}
                          >
                            {wf.name}
                          </Link>
                          {wf.description ? (
                            <div style={{ fontSize: '0.78rem', color: 'var(--ff-text-secondary)' }}>
                              {wf.description}
                            </div>
                          ) : null}
                          <div
                            className="ff-mono"
                            style={{ fontSize: '0.72rem', color: 'var(--ff-text-muted)' }}
                          >
                            {formatShortId(wf.id)}
                          </div>
                        </td>
                        <td style={{ fontSize: '0.78rem', color: 'var(--ff-text-secondary)' }}>
                          {formatDateTime(wf.updatedAt)}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <Link href={`/app/workflows/${wf.id}`} className="ff-btn ff-btn-sm">
                            Open
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {hasMore && nextCursor ? (
                <div style={{ marginTop: '0.9rem' }}>
                  <button
                    type="button"
                    className="ff-btn ff-btn-sm"
                    onClick={() => {
                      void handleLoadMore();
                    }}
                    disabled={loadingMore}
                  >
                    {loadingMore ? 'Loading more...' : 'Load more workflows'}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </section>

        <section className="ff-card">
          <h2 className="ff-card-title" style={{ marginBottom: '0.85rem' }}>
            New Workflow
          </h2>

          {!canMutate ? (
            <div className="ff-alert" data-tone="info">
              <span>
                Your workspace role is <strong>MEMBER</strong> (read-only). Only OWNER or ADMIN
                members can create or edit workflow drafts.
              </span>
            </div>
          ) : (
            <form
              onSubmit={(e) => {
                void handleCreateWorkflow(e);
              }}
              style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}
              noValidate
            >
              <ErrorAlert error={createError} />

              <div className="ff-field">
                <label className="ff-label" htmlFor="wf-create-name">
                  Workflow Name
                </label>
                <input
                  id="wf-create-name"
                  name="name"
                  type="text"
                  className="ff-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="PR Risk Analyzer"
                  disabled={creating}
                  required
                />
              </div>

              <div className="ff-field">
                <label className="ff-label" htmlFor="wf-create-desc">
                  Description (optional)
                </label>
                <textarea
                  id="wf-create-desc"
                  name="description"
                  className="ff-textarea"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Computes weighted file risk score from PR metadata."
                  disabled={creating}
                />
              </div>

              <div className="ff-field">
                <label className="ff-label" htmlFor="wf-create-template">
                  Initial Draft Graph
                </label>
                <select
                  id="wf-create-template"
                  className="ff-select"
                  value={template}
                  onChange={(e) => setTemplate(e.target.value as DraftTemplateOption)}
                  disabled={creating}
                >
                  <option value="starter_linear">
                    Starter Pipeline (INPUT &rarr; TRANSFORM &rarr; OUTPUT)
                  </option>
                  <option value="starter_llm">
                    Starter Gemini LLM (INPUT &rarr; LLM &rarr; OUTPUT)
                  </option>
                  <option value="empty_canvas">Empty Draft Graph (0 nodes, 0 edges)</option>
                  <option value="null_draft">Uninitialized Draft (SQL NULL)</option>
                </select>
              </div>

              <div>
                <button type="submit" className="ff-btn ff-btn-primary" disabled={creating}>
                  {creating ? 'Creating...' : 'Create Workflow'}
                </button>
              </div>
            </form>
          )}
        </section>
      </div>
    </div>
  );
}
