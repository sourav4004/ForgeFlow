'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import {
  EXECUTION_STATUS_VALUES,
  type ExecutionStatusDto,
  type ExecutionSummaryDto,
  type WorkflowSummaryDto,
  type WorkflowVersionSummaryDto,
} from '@flowforge/contracts';
import { ExecutionLaunchCard } from '../../../components/ExecutionLaunchCard';
import { EmptyState, ErrorAlert, LoadingState, StatusBadge } from '../../../components/ui';
import { useAuth } from '../../../lib/auth-context';
import { formatDateTime, formatShortId } from '../../../lib/formatters';
import { useWorkspace } from '../../../lib/workspace-context';

function ExecutionsPageContent() {
  const searchParams = useSearchParams();
  const initialWorkflowParam = searchParams?.get('workflowId') ?? '';
  const initialVersionParam = searchParams?.get('versionId') ?? '';

  const { apiClient } = useAuth();
  const { activeWorkspace, canMutate, loading: workspacesLoading } = useWorkspace();

  const [executions, setExecutions] = useState<readonly ExecutionSummaryDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [statusFilter, setStatusFilter] = useState<ExecutionStatusDto | 'ALL'>('ALL');
  const [loadingExecutions, setLoadingExecutions] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<unknown>(null);

  const [workflows, setWorkflows] = useState<readonly WorkflowSummaryDto[]>([]);
  const [selectedLaunchWorkflowId, setSelectedLaunchWorkflowId] = useState(initialWorkflowParam);
  const [launchVersions, setLaunchVersions] = useState<readonly WorkflowVersionSummaryDto[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);

  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(() => {
        if (!activeWorkspace) {
          return null;
        }
        if (active) {
          setLoadingExecutions(true);
          setListError(null);
        }
        return apiClient.listWorkspaceExecutions(activeWorkspace.id, {
          limit: 20,
          ...(statusFilter !== 'ALL' ? { status: statusFilter } : {}),
        });
      })
      .then((response) => {
        if (!active) return;
        if (!response) {
          setExecutions([]);
          setNextCursor(null);
          setHasMore(false);
          return;
        }
        setExecutions(response.items);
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
          setLoadingExecutions(false);
        }
      });

    return () => {
      active = false;
    };
  }, [apiClient, activeWorkspace, statusFilter, refreshTick]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => {
        if (!activeWorkspace) {
          return null;
        }
        return apiClient.listWorkflows(activeWorkspace.id, { limit: 100 });
      })
      .then((res) => {
        if (cancelled) return;
        if (!res) {
          setWorkflows([]);
          setSelectedLaunchWorkflowId('');
          return;
        }
        setWorkflows(res.items);
        setSelectedLaunchWorkflowId((curr) =>
          curr && res.items.some((w) => w.id === curr) ? curr : (res.items[0]?.id ?? ''),
        );
      })
      .catch(() => {
        if (!cancelled) setWorkflows([]);
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, activeWorkspace]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => {
        if (!activeWorkspace || !selectedLaunchWorkflowId) {
          return null;
        }
        if (!cancelled) {
          setLoadingVersions(true);
        }
        return apiClient.listWorkflowVersions(activeWorkspace.id, selectedLaunchWorkflowId, {
          limit: 100,
        });
      })
      .then((res) => {
        if (cancelled) return;
        setLaunchVersions(res ? res.items : []);
      })
      .catch(() => {
        if (!cancelled) setLaunchVersions([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingVersions(false);
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, activeWorkspace, selectedLaunchWorkflowId]);

  const handleLoadMore = async () => {
    if (!activeWorkspace || !nextCursor) return;
    setLoadingMore(true);
    setListError(null);
    try {
      const response = await apiClient.listWorkspaceExecutions(activeWorkspace.id, {
        limit: 20,
        cursor: nextCursor,
        ...(statusFilter !== 'ALL' ? { status: statusFilter } : {}),
      });
      setExecutions((prev) => [...prev, ...response.items]);
      setNextCursor(response.nextCursor);
      setHasMore(response.hasMore);
    } catch (err) {
      setListError(err);
    } finally {
      setLoadingMore(false);
    }
  };

  if (workspacesLoading) {
    return <LoadingState message="Loading active workspace..." />;
  }

  if (!activeWorkspace) {
    return (
      <EmptyState
        title="No workspace selected"
        description="Select or create a workspace to view or trigger executions."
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
          <h1 className="ff-page-title">Executions</h1>
          <p className="ff-page-subtitle">
            Workspace <strong style={{ color: 'var(--ff-text)' }}>{activeWorkspace.name}</strong>{' '}
            &bull; <StatusBadge label={activeWorkspace.role} />
          </p>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
          <select
            aria-label="Filter executions by status"
            className="ff-select"
            style={{ width: 'auto' }}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as ExecutionStatusDto | 'ALL')}
          >
            <option value="ALL">All Statuses</option>
            {EXECUTION_STATUS_VALUES.map((st) => (
              <option key={st} value={st}>
                {st}
              </option>
            ))}
          </select>

          <button
            type="button"
            className="ff-btn ff-btn-sm"
            onClick={() => setRefreshTick((n) => n + 1)}
            disabled={loadingExecutions}
          >
            {loadingExecutions ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </div>

      <div className="ff-alert" data-tone="info">
        <span>
          Starting an execution persists a <strong>PENDING</strong> Execution and transactional
          OutboxEvent (HTTP 202). Background outbox relay and BullMQ workers transition queued runs
          through <strong>RUNNING</strong> to <strong>COMPLETED</strong> or <strong>FAILED</strong>.
        </span>
      </div>

      <ErrorAlert error={listError} title="Failed to load executions" />

      <div className="ff-grid-two" style={{ alignItems: 'start' }}>
        <section className="ff-card">
          <div className="ff-card-header">
            <h2 className="ff-card-title">Execution History</h2>
            <span className="ff-badge">
              {executions.length}
              {hasMore ? '+' : ''}
            </span>
          </div>

          {loadingExecutions && executions.length === 0 ? (
            <LoadingState message="Loading executions..." />
          ) : executions.length === 0 ? (
            <EmptyState
              title="No matching executions"
              description="Submit an execution against a published workflow version using the launcher."
            />
          ) : (
            <>
              <div className="ff-table-wrap">
                <table className="ff-table">
                  <thead>
                    <tr>
                      <th>Execution</th>
                      <th>Status</th>
                      <th>Trigger</th>
                      <th>Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {executions.map((exec) => (
                      <tr key={exec.id}>
                        <td>
                          <Link
                            href={`/app/executions/${exec.id}`}
                            className="ff-mono"
                            style={{ color: 'var(--ff-accent-text)', fontWeight: 600 }}
                          >
                            {formatShortId(exec.id)}
                          </Link>
                          <div
                            className="ff-mono"
                            style={{ fontSize: '0.72rem', color: 'var(--ff-text-muted)' }}
                          >
                            wf: {formatShortId(exec.workflowId)} &bull; ver:{' '}
                            {formatShortId(exec.workflowVersionId)}
                          </div>
                        </td>
                        <td>
                          <StatusBadge label={exec.status} />
                        </td>
                        <td className="ff-mono" style={{ fontSize: '0.8rem' }}>
                          {exec.triggerType}
                        </td>
                        <td style={{ fontSize: '0.78rem', color: 'var(--ff-text-secondary)' }}>
                          {formatDateTime(exec.createdAt)}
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
                    {loadingMore ? 'Loading...' : 'Load more executions'}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </section>

        <section className="ff-card">
          <div className="ff-card-header">
            <h2 className="ff-card-title">Start Execution</h2>
            <StatusBadge label="Idempotent POST" tone="accent" />
          </div>

          {workflows.length === 0 ? (
            <EmptyState
              title="No workflows in workspace"
              description="Create and publish a workflow before initiating an execution."
              action={
                <Link href="/app/workflows" className="ff-btn ff-btn-primary ff-btn-sm">
                  Go to Workflows
                </Link>
              }
            />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div className="ff-field">
                <label className="ff-label" htmlFor="launch-workflow-select">
                  Workflow
                </label>
                <select
                  id="launch-workflow-select"
                  className="ff-select"
                  value={selectedLaunchWorkflowId}
                  onChange={(e) => setSelectedLaunchWorkflowId(e.target.value)}
                >
                  {workflows.map((wf) => (
                    <option key={wf.id} value={wf.id}>
                      {wf.name}
                    </option>
                  ))}
                </select>
              </div>

              {loadingVersions ? (
                <LoadingState message="Loading published versions..." />
              ) : (
                <ExecutionLaunchCard
                  key={selectedLaunchWorkflowId}
                  workspaceId={activeWorkspace.id}
                  workflowId={selectedLaunchWorkflowId}
                  versions={launchVersions}
                  defaultVersionId={initialVersionParam || undefined}
                  canStart={canMutate}
                />
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export default function ExecutionsPage() {
  return (
    <Suspense fallback={<LoadingState message="Loading executions..." />}>
      <ExecutionsPageContent />
    </Suspense>
  );
}
