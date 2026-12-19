'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { WorkflowDetailDto, WorkflowVersionDetailDto } from '@flowforge/contracts';
import { EmptyState, ErrorAlert, LoadingState, StatusBadge } from '../../../../../../components/ui';
import { useAuth } from '../../../../../../lib/auth-context';
import {
  formatDateTime,
  formatJson,
  parseWorkflowGraphOrNull,
} from '../../../../../../lib/formatters';
import { useWorkspace } from '../../../../../../lib/workspace-context';

export default function WorkflowVersionDetailPage() {
  const params = useParams<{ workflowId: string; versionId: string }>();
  const workflowId = params?.workflowId ?? '';
  const versionId = params?.versionId ?? '';

  const { apiClient } = useAuth();
  const { activeWorkspace, canMutate } = useWorkspace();

  const [workflow, setWorkflow] = useState<WorkflowDetailDto | null>(null);
  const [version, setVersion] = useState<WorkflowVersionDetailDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => {
        if (!activeWorkspace || !workflowId || !versionId) {
          return null;
        }
        if (!cancelled) {
          setLoading(true);
          setError(null);
        }
        return Promise.all([
          apiClient.getWorkflow(activeWorkspace.id, workflowId),
          apiClient.getWorkflowVersion(activeWorkspace.id, workflowId, versionId),
        ]);
      })
      .then((res) => {
        if (!cancelled && res) {
          const [wf, ver] = res;
          setWorkflow(wf);
          setVersion(ver);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [apiClient, activeWorkspace, workflowId, versionId]);

  if (!activeWorkspace) {
    return (
      <EmptyState
        title="No active workspace selected"
        description="Select a workspace before viewing a workflow version snapshot."
      />
    );
  }

  if (loading) {
    return <LoadingState message="Loading immutable workflow version..." />;
  }

  if (error || !version) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        <ErrorAlert
          error={error ?? 'Published version was not found.'}
          title="Version load failed"
        />
        <Link href={`/app/workflows/${workflowId}`} className="ff-btn ff-btn-sm">
          &larr; Back to Workflow
        </Link>
      </div>
    );
  }

  const parsedGraph = parseWorkflowGraphOrNull(version.definition);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <div className="ff-page-header">
        <div>
          <Link
            href={`/app/workflows/${workflowId}`}
            style={{ fontSize: '0.8rem', color: 'var(--ff-accent-text)' }}
          >
            &larr; Back to {workflow?.name ?? 'Workflow'}
          </Link>
          <div
            style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', marginTop: '0.35rem' }}
          >
            <h1 className="ff-page-title">Version v{version.versionNumber}</h1>
            <StatusBadge label="PUBLISHED" />
            <StatusBadge label="IMMUTABLE SNAPSHOT" tone="accent" />
          </div>
          <p className="ff-page-subtitle ff-mono">
            versionId: {version.id} &bull; published {formatDateTime(version.createdAt)}
          </p>
        </div>

        {canMutate ? (
          <Link
            href={`/app/executions?workflowId=${encodeURIComponent(workflowId)}&versionId=${encodeURIComponent(version.id)}`}
            className="ff-btn ff-btn-primary"
          >
            Run This Version
          </Link>
        ) : null}
      </div>

      <div className="ff-alert" data-tone="info">
        <strong>Immutable Snapshot Guarantee</strong>
        <span>
          Published workflow versions are read-only PostgreSQL snapshots. Editing the workflow draft
          does not mutate version v{version.versionNumber}.
        </span>
      </div>

      {parsedGraph ? (
        <div className="ff-grid-two">
          <section className="ff-card">
            <h2 className="ff-card-title" style={{ marginBottom: '0.75rem' }}>
              Nodes ({parsedGraph.nodes.length})
            </h2>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              {parsedGraph.nodes.map((node) => (
                <div
                  key={node.id}
                  className="ff-card ff-card-compact"
                  style={{ background: 'var(--ff-bg-subtle)' }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      marginBottom: '0.45rem',
                    }}
                  >
                    <span className="ff-mono" style={{ fontWeight: 600 }}>
                      {node.id}
                    </span>
                    <StatusBadge label={node.type} />
                  </div>
                  <pre className="ff-code-block">{JSON.stringify(node.config, null, 2)}</pre>
                </div>
              ))}
            </div>
          </section>

          <section className="ff-card">
            <h2 className="ff-card-title" style={{ marginBottom: '0.75rem' }}>
              Edges ({parsedGraph.edges.length}) &amp; Raw Snapshot JSON
            </h2>
            <ul
              style={{
                paddingLeft: '1.1rem',
                marginBottom: '1rem',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.35rem',
                fontSize: '0.84rem',
              }}
            >
              {parsedGraph.edges.map((edge) => (
                <li key={edge.id} className="ff-mono">
                  {edge.id}: {edge.source} &rarr; {edge.target}
                </li>
              ))}
            </ul>
            <pre className="ff-code-block">{formatJson(version.definition)}</pre>
          </section>
        </div>
      ) : (
        <section className="ff-card">
          <h2 className="ff-card-title" style={{ marginBottom: '0.75rem' }}>
            Snapshot Definition JSON
          </h2>
          <pre className="ff-code-block">{formatJson(version.definition)}</pre>
        </section>
      )}
    </div>
  );
}
