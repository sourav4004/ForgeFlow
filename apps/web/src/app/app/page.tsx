'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type {
  ExecutionListResponseDto,
  WorkflowListResponseDto,
  WorkspaceDto,
} from '@flowforge/contracts';
import { WorkspaceCreatorForm } from '../../components/WorkspaceCreatorForm';
import { EmptyState, ErrorAlert, LoadingState, StatusBadge } from '../../components/ui';
import { useAuth } from '../../lib/auth-context';
import { formatDateTime, formatShortId } from '../../lib/formatters';
import { useWorkspace } from '../../lib/workspace-context';

export default function OverviewDashboardPage() {
  const { apiClient } = useAuth();
  const {
    workspaces,
    activeWorkspace,
    canMutate,
    loading: workspacesLoading,
    error: workspaceError,
  } = useWorkspace();

  const [workspaceDetail, setWorkspaceDetail] = useState<WorkspaceDto | null>(null);
  const [workflowsData, setWorkflowsData] = useState<WorkflowListResponseDto | null>(null);
  const [executionsData, setExecutionsData] = useState<ExecutionListResponseDto | null>(null);
  const [loadingData, setLoadingData] = useState(false);
  const [dataError, setDataError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;

    void Promise.resolve()
      .then(() => {
        if (!activeWorkspace) {
          return null;
        }
        if (active) {
          setLoadingData(true);
          setDataError(null);
        }
        return Promise.all([
          apiClient.getWorkspace(activeWorkspace.id),
          apiClient.listWorkflows(activeWorkspace.id, { limit: 100 }),
          apiClient.listWorkspaceExecutions(activeWorkspace.id, { limit: 20 }),
        ]);
      })
      .then((res) => {
        if (!active) return;
        if (!res) {
          setWorkspaceDetail(null);
          setWorkflowsData(null);
          setExecutionsData(null);
          setDataError(null);
          return;
        }
        const [detail, workflows, executions] = res;
        setWorkspaceDetail(detail);
        setWorkflowsData(workflows);
        setExecutionsData(executions);
      })
      .catch((err) => {
        if (active) {
          setDataError(err);
        }
      })
      .finally(() => {
        if (active) {
          setLoadingData(false);
        }
      });

    return () => {
      active = false;
    };
  }, [apiClient, activeWorkspace]);

  if (workspacesLoading) {
    return <LoadingState message="Loading workspaces..." />;
  }

  if (workspaceError) {
    return <ErrorAlert error={workspaceError} title="Unable to load workspaces" />;
  }

  if (workspaces.length === 0 || !activeWorkspace) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
        <div className="ff-page-header">
          <div>
            <h1 className="ff-page-title">Workspace Overview</h1>
            <p className="ff-page-subtitle">
              Create a workspace for your documents, research conversations and workflows.
            </p>
          </div>
        </div>

        <EmptyState
          title="No workspaces found for this account"
          description="Create your first workspace below, then upload documents and start a conversation."
        />

        <div className="ff-card" style={{ maxWidth: '520px' }}>
          <h2 className="ff-card-title" style={{ marginBottom: '0.85rem' }}>
            Create First Workspace
          </h2>
          <WorkspaceCreatorForm />
        </div>
      </div>
    );
  }

  const displayedDetail = workspaceDetail ?? activeWorkspace;
  const workflowCountLabel = workflowsData
    ? workflowsData.hasMore
      ? `${workflowsData.items.length}+`
      : String(workflowsData.items.length)
    : '—';

  const executionCountLabel = executionsData
    ? executionsData.hasMore
      ? `${executionsData.items.length}+`
      : String(executionsData.items.length)
    : '—';

  const recentWorkflows = workflowsData?.items.slice(0, 5) ?? [];
  const recentExecutions = executionsData?.items.slice(0, 5) ?? [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <div className="ff-page-header">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
            <h1 className="ff-page-title">{displayedDetail.name}</h1>
            <StatusBadge label={displayedDetail.role} />
          </div>
          <p className="ff-page-subtitle ff-mono">
            slug: {displayedDetail.slug} &bull; id: {formatShortId(displayedDetail.id)}
          </p>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <Link href="/app/research" className="ff-btn ff-btn-primary">
            Open research assistant
          </Link>
          <Link href="/app/workflows" className="ff-btn">
            {canMutate ? 'Manage & Create Workflows' : 'Browse Workflows'}
          </Link>
          <Link href="/app/executions" className="ff-btn">
            View Executions
          </Link>
        </div>
      </div>

      <ErrorAlert error={dataError} title="Failed to load workspace overview data" />

      {loadingData && !workflowsData ? (
        <LoadingState message="Fetching workflows and executions..." />
      ) : (
        <>
          <div className="ff-grid-stats">
            <div className="ff-card ff-card-compact">
              <div style={{ fontSize: '0.75rem', color: 'var(--ff-text-muted)' }}>
                Workspace Role
              </div>
              <div style={{ marginTop: '0.35rem', fontSize: '1.2rem', fontWeight: 650 }}>
                {displayedDetail.role}
              </div>
              <div
                style={{
                  fontSize: '0.75rem',
                  color: 'var(--ff-text-secondary)',
                  marginTop: '0.25rem',
                }}
              >
                {canMutate ? 'Can author drafts, publish & execute' : 'Read-only access'}
              </div>
            </div>

            <div className="ff-card ff-card-compact">
              <div style={{ fontSize: '0.75rem', color: 'var(--ff-text-muted)' }}>Workflows</div>
              <div
                className="ff-mono"
                style={{ marginTop: '0.35rem', fontSize: '1.35rem', fontWeight: 650 }}
              >
                {workflowCountLabel}
              </div>
              <div
                style={{
                  fontSize: '0.75rem',
                  color: 'var(--ff-text-secondary)',
                  marginTop: '0.25rem',
                }}
              >
                Scoped to this workspace
              </div>
            </div>

            <div className="ff-card ff-card-compact">
              <div style={{ fontSize: '0.75rem', color: 'var(--ff-text-muted)' }}>
                Recent Executions
              </div>
              <div
                className="ff-mono"
                style={{ marginTop: '0.35rem', fontSize: '1.35rem', fontWeight: 650 }}
              >
                {executionCountLabel}
              </div>
              <div
                style={{
                  fontSize: '0.75rem',
                  color: 'var(--ff-text-secondary)',
                  marginTop: '0.25rem',
                }}
              >
                Persisted execution requests
              </div>
            </div>

            <div className="ff-card ff-card-compact">
              <div style={{ fontSize: '0.75rem', color: 'var(--ff-text-muted)' }}>
                Workspace Created
              </div>
              <div style={{ marginTop: '0.35rem', fontSize: '0.9rem', fontWeight: 600 }}>
                {formatDateTime(displayedDetail.createdAt)}
              </div>
              <div
                style={{
                  fontSize: '0.75rem',
                  color: 'var(--ff-text-secondary)',
                  marginTop: '0.25rem',
                }}
              >
                Updated {formatDateTime(displayedDetail.updatedAt)}
              </div>
            </div>
          </div>

          <div className="ff-grid-two">
            <section className="ff-card">
              <div className="ff-card-header">
                <h2 className="ff-card-title">Recent Workflows</h2>
                <Link
                  href="/app/workflows"
                  style={{ fontSize: '0.8rem', color: 'var(--ff-accent-text)' }}
                >
                  All workflows &rarr;
                </Link>
              </div>
              {recentWorkflows.length === 0 ? (
                <p style={{ color: 'var(--ff-text-secondary)', fontSize: '0.85rem' }}>
                  No workflows created in this workspace yet.
                </p>
              ) : (
                <div className="ff-table-wrap">
                  <table className="ff-table">
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Updated</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {recentWorkflows.map((wf) => (
                        <tr key={wf.id}>
                          <td>
                            <div style={{ fontWeight: 550 }}>{wf.name}</div>
                            {wf.description ? (
                              <div style={{ fontSize: '0.75rem', color: 'var(--ff-text-muted)' }}>
                                {wf.description}
                              </div>
                            ) : null}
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
              )}
            </section>

            <section className="ff-card">
              <div className="ff-card-header">
                <h2 className="ff-card-title">Recent Executions</h2>
                <Link
                  href="/app/executions"
                  style={{ fontSize: '0.8rem', color: 'var(--ff-accent-text)' }}
                >
                  All executions &rarr;
                </Link>
              </div>
              {recentExecutions.length === 0 ? (
                <p style={{ color: 'var(--ff-text-secondary)', fontSize: '0.85rem' }}>
                  No executions have been initiated in this workspace yet.
                </p>
              ) : (
                <div className="ff-table-wrap">
                  <table className="ff-table">
                    <thead>
                      <tr>
                        <th>Execution</th>
                        <th>Status</th>
                        <th>Created</th>
                      </tr>
                    </thead>
                    <tbody>
                      {recentExecutions.map((exec) => (
                        <tr key={exec.id}>
                          <td>
                            <Link
                              href={`/app/executions/${exec.id}`}
                              className="ff-mono"
                              style={{ color: 'var(--ff-accent-text)', fontSize: '0.8rem' }}
                            >
                              {formatShortId(exec.id)}
                            </Link>
                          </td>
                          <td>
                            <StatusBadge label={exec.status} />
                          </td>
                          <td style={{ fontSize: '0.78rem', color: 'var(--ff-text-secondary)' }}>
                            {formatDateTime(exec.createdAt)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
