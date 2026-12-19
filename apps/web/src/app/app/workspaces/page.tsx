'use client';

import { useEffect, useState } from 'react';
import type { WorkspaceDto } from '@flowforge/contracts';
import { WorkspaceCreatorForm } from '../../../components/WorkspaceCreatorForm';
import { EmptyState, ErrorAlert, LoadingState, StatusBadge } from '../../../components/ui';
import { useAuth } from '../../../lib/auth-context';
import { formatDateTime } from '../../../lib/formatters';
import { useWorkspace } from '../../../lib/workspace-context';

export default function WorkspacesPage() {
  const { apiClient } = useAuth();
  const {
    workspaces,
    selectedWorkspaceId,
    activeWorkspace,
    loading,
    error,
    selectWorkspace,
    refreshWorkspaces,
  } = useWorkspace();

  const [detail, setDetail] = useState<WorkspaceDto | null>(null);
  const [detailError, setDetailError] = useState<unknown>(null);
  const [createdNotice, setCreatedNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => {
        if (!selectedWorkspaceId) {
          return null;
        }
        if (!cancelled) {
          setDetailError(null);
        }
        return apiClient.getWorkspace(selectedWorkspaceId);
      })
      .then((ws) => {
        if (!cancelled) {
          setDetail(ws);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setDetailError(err);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [apiClient, selectedWorkspaceId]);

  const activeDetails = detail ?? activeWorkspace;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <div className="ff-page-header">
        <div>
          <h1 className="ff-page-title">Workspaces</h1>
          <p className="ff-page-subtitle">
            Switch between tenant workspaces or create a new isolated workspace.
          </p>
        </div>
        <button
          type="button"
          className="ff-btn ff-btn-sm"
          onClick={() => {
            void refreshWorkspaces();
          }}
          disabled={loading}
        >
          {loading ? 'Refreshing...' : 'Refresh List'}
        </button>
      </div>

      <ErrorAlert error={error} title="Workspace loading failed" />
      <ErrorAlert error={detailError} title="Workspace details failed" />

      {createdNotice ? (
        <div className="ff-alert" data-tone="success" role="status">
          {createdNotice}
        </div>
      ) : null}

      <div className="ff-grid-two">
        <section className="ff-card">
          <div className="ff-card-header">
            <h2 className="ff-card-title">Your Workspaces</h2>
            <span className="ff-badge">{workspaces.length}</span>
          </div>

          {loading && workspaces.length === 0 ? (
            <LoadingState message="Loading workspaces..." />
          ) : workspaces.length === 0 ? (
            <EmptyState
              title="No workspaces yet"
              description="Use the form on the right to create your first workspace as OWNER."
            />
          ) : (
            <div className="ff-table-wrap">
              <table className="ff-table">
                <thead>
                  <tr>
                    <th>Workspace</th>
                    <th>Slug</th>
                    <th>Role</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {workspaces.map((ws) => {
                    const isSelected = ws.id === selectedWorkspaceId;
                    return (
                      <tr key={ws.id}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{ws.name}</div>
                          <div
                            className="ff-mono"
                            style={{ fontSize: '0.72rem', color: 'var(--ff-text-muted)' }}
                          >
                            {ws.id}
                          </div>
                        </td>
                        <td className="ff-mono" style={{ fontSize: '0.8rem' }}>
                          {ws.slug}
                        </td>
                        <td>
                          <StatusBadge label={ws.role} />
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {isSelected ? (
                            <StatusBadge label="Active" tone="success" />
                          ) : (
                            <button
                              type="button"
                              className="ff-btn ff-btn-sm"
                              onClick={() => {
                                setCreatedNotice(null);
                                selectWorkspace(ws.id);
                              }}
                            >
                              Select
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <section className="ff-card">
            <h2 className="ff-card-title" style={{ marginBottom: '0.85rem' }}>
              Create Workspace
            </h2>
            <WorkspaceCreatorForm
              onCreated={(ws) => {
                setDetail(ws);
                setCreatedNotice(`Workspace "${ws.name}" (${ws.slug}) created and selected.`);
              }}
            />
          </section>

          {activeDetails ? (
            <section className="ff-card">
              <div className="ff-card-header">
                <h2 className="ff-card-title">Selected Workspace Details</h2>
                <StatusBadge label={activeDetails.role} />
              </div>
              <dl
                style={{
                  display: 'grid',
                  gridTemplateColumns: '120px minmax(0, 1fr)',
                  rowGap: '0.5rem',
                  columnGap: '0.75rem',
                  fontSize: '0.84rem',
                }}
              >
                <dt style={{ color: 'var(--ff-text-muted)' }}>Name</dt>
                <dd style={{ fontWeight: 550 }}>{activeDetails.name}</dd>
                <dt style={{ color: 'var(--ff-text-muted)' }}>Slug</dt>
                <dd className="ff-mono">{activeDetails.slug}</dd>
                <dt style={{ color: 'var(--ff-text-muted)' }}>Workspace ID</dt>
                <dd className="ff-mono" style={{ wordBreak: 'break-all' }}>
                  {activeDetails.id}
                </dd>
                <dt style={{ color: 'var(--ff-text-muted)' }}>Created</dt>
                <dd>{formatDateTime(activeDetails.createdAt)}</dd>
                <dt style={{ color: 'var(--ff-text-muted)' }}>Updated</dt>
                <dd>{formatDateTime(activeDetails.updatedAt)}</dd>
              </dl>
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
