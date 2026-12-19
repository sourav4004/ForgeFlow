'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import {
  UpdateWorkflowRequestSchema,
  type PublishWorkflowResponseDto,
  type WorkflowDetailDto,
  type WorkflowGraph,
  type WorkflowVersionSummaryDto,
} from '@flowforge/contracts';
import { ExecutionLaunchCard } from '../../../../components/ExecutionLaunchCard';
import { WorkflowEditor } from '../../../../components/editor/WorkflowEditor';
import { EmptyState, ErrorAlert, LoadingState, StatusBadge } from '../../../../components/ui';
import { useAuth } from '../../../../lib/auth-context';
import { ApiClientError } from '../../../../lib/errors';
import { formatDateTime, parseWorkflowGraphOrNull } from '../../../../lib/formatters';
import { useWorkspace } from '../../../../lib/workspace-context';

function buildSuggestedInputJson(graph: WorkflowGraph | null): string {
  if (!graph) return '{}';
  const inputNode = graph.nodes.find((n) => n.type === 'INPUT');
  if (!inputNode || !Array.isArray(inputNode.config['fields'])) {
    return '{}';
  }
  const sample: Record<string, unknown> = {};
  for (const rawField of inputNode.config['fields']) {
    if (typeof rawField === 'object' && rawField !== null) {
      const field = rawField as { name?: unknown; type?: unknown; defaultValue?: unknown };
      if (typeof field.name !== 'string') continue;
      if ('defaultValue' in field && field.defaultValue !== undefined) {
        sample[field.name] = field.defaultValue;
      } else if (field.type === 'number') {
        sample[field.name] = 4;
      } else if (field.type === 'boolean') {
        sample[field.name] = true;
      } else if (field.type === 'json') {
        sample[field.name] = {};
      } else {
        sample[field.name] = 'example';
      }
    }
  }
  return JSON.stringify(sample, null, 2);
}

export default function WorkflowDetailPage() {
  const params = useParams<{ workflowId: string }>();
  const workflowId = params?.workflowId ?? '';

  const { apiClient } = useAuth();
  const { activeWorkspace, canMutate } = useWorkspace();

  const [workflow, setWorkflow] = useState<WorkflowDetailDto | null>(null);
  const [versions, setVersions] = useState<readonly WorkflowVersionSummaryDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);

  const [draftName, setDraftName] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [draftGraph, setDraftGraph] = useState<WorkflowGraph | null>(null);
  const [dirty, setDirty] = useState(false);

  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [lastPublishOutcome, setLastPublishOutcome] = useState<PublishWorkflowResponseDto | null>(
    null,
  );

  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(() => {
        if (!activeWorkspace || !workflowId) {
          return null;
        }
        if (active) {
          setLoading(true);
          setLoadError(null);
        }
        return Promise.all([
          apiClient.getWorkflow(activeWorkspace.id, workflowId),
          apiClient.listWorkflowVersions(activeWorkspace.id, workflowId, { limit: 100 }),
        ]);
      })
      .then((res) => {
        if (!active || !res) {
          return;
        }
        const [wf, versionsRes] = res;
        setWorkflow(wf);
        setVersions(versionsRes.items);
        setDraftName(wf.name);
        setDraftDescription(wf.description ?? '');
        setDraftGraph(parseWorkflowGraphOrNull(wf.draftGraph));
        setDirty(false);
      })
      .catch((err) => {
        if (active) {
          setLoadError(err);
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
  }, [apiClient, activeWorkspace, workflowId]);

  const handleSaveDraft = async () => {
    if (!activeWorkspace || !workflow) return;
    setActionError(null);
    setActionNotice(null);

    const payload = {
      name: draftName,
      description: draftDescription.trim().length > 0 ? draftDescription : null,
      draftGraph,
    };

    const parsed = UpdateWorkflowRequestSchema.safeParse(payload);
    if (!parsed.success) {
      setActionError(
        new ApiClientError(
          400,
          'Validation Failed',
          'Draft failed structural schema validation before saving.',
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

    setSaving(true);
    try {
      const updated = await apiClient.updateWorkflow(activeWorkspace.id, workflow.id, parsed.data);
      setWorkflow(updated);
      setDraftName(updated.name);
      setDraftDescription(updated.description ?? '');
      setDraftGraph(parseWorkflowGraphOrNull(updated.draftGraph));
      setDirty(false);
      setActionNotice('Draft saved to PostgreSQL. Published versions remain unchanged.');
    } catch (err) {
      setActionError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleClearDraft = async () => {
    if (!activeWorkspace || !workflow) return;
    setActionError(null);
    setActionNotice(null);
    setSaving(true);
    try {
      const updated = await apiClient.updateWorkflow(activeWorkspace.id, workflow.id, {
        draftGraph: null,
      });
      setWorkflow(updated);
      setDraftGraph(null);
      setDirty(false);
      setActionNotice('Workflow draft graph cleared to SQL NULL.');
    } catch (err) {
      setActionError(err);
    } finally {
      setSaving(false);
    }
  };

  const handlePublish = async () => {
    if (!activeWorkspace || !workflow) return;
    setActionError(null);
    setActionNotice(null);
    setLastPublishOutcome(null);
    setPublishing(true);
    try {
      const result = await apiClient.publishWorkflow(activeWorkspace.id, workflow.id);
      setLastPublishOutcome(result);
      const versionsRes = await apiClient.listWorkflowVersions(activeWorkspace.id, workflow.id, {
        limit: 100,
      });
      setVersions(versionsRes.items);
      setActionNotice(
        result.status === 'created'
          ? `Published new immutable version v${result.versionNumber}.`
          : `Draft matches latest published snapshot — reused existing v${result.versionNumber}.`,
      );
    } catch (err) {
      setActionError(err);
    } finally {
      setPublishing(false);
    }
  };

  const latestVersion = useMemo(() => {
    if (versions.length === 0) return null;
    return [...versions].sort((a, b) => b.versionNumber - a.versionNumber)[0] ?? null;
  }, [versions]);

  const suggestedInputJson = useMemo(() => buildSuggestedInputJson(draftGraph), [draftGraph]);

  if (!activeWorkspace) {
    return (
      <EmptyState
        title="No workspace selected"
        description="Select a workspace before editing a workflow."
      />
    );
  }

  if (loading) {
    return <LoadingState message="Loading workflow and published versions..." />;
  }

  if (loadError || !workflow) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        <ErrorAlert
          error={loadError ?? 'Workflow was not found.'}
          title="Failed to load workflow"
        />
        <Link href="/app/workflows" className="ff-btn ff-btn-sm">
          &larr; Back to Workflows
        </Link>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <div className="ff-page-header">
        <div>
          <Link
            href="/app/workflows"
            style={{ fontSize: '0.8rem', color: 'var(--ff-accent-text)' }}
          >
            &larr; Workflows
          </Link>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '0.6rem',
              marginTop: '0.35rem',
              flexWrap: 'wrap',
            }}
          >
            <h1 className="ff-page-title">{workflow.name}</h1>
            <StatusBadge label="DRAFT" />
            {latestVersion ? (
              <StatusBadge label={`PUBLISHED v${latestVersion.versionNumber}`} tone="success" />
            ) : (
              <StatusBadge label="Unpublished" tone="neutral" />
            )}
          </div>
          <p className="ff-page-subtitle ff-mono">
            workflowId: {workflow.id} &bull; updated {formatDateTime(workflow.updatedAt)}
          </p>
        </div>

        {canMutate ? (
          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="ff-btn ff-btn-primary"
              disabled={publishing || saving || dirty}
              title={dirty ? 'Save draft changes before publishing' : undefined}
              onClick={() => {
                void handlePublish();
              }}
            >
              {publishing ? 'Publishing...' : 'Publish Saved Draft'}
            </button>
          </div>
        ) : null}
      </div>

      {dirty && canMutate ? (
        <div className="ff-alert" data-tone="warning">
          <span>
            You have unsaved draft changes. Save Draft first before publishing so your latest edits
            are included in the immutable version snapshot.
          </span>
        </div>
      ) : null}

      <ErrorAlert error={actionError} onDismiss={() => setActionError(null)} />

      {actionNotice ? (
        <div className="ff-alert" data-tone="success" role="status">
          <span>{actionNotice}</span>
          {lastPublishOutcome && lastPublishOutcome.advisories.length > 0 ? (
            <ul style={{ paddingLeft: '1.1rem', fontSize: '0.8rem' }}>
              {lastPublishOutcome.advisories.map((adv, idx) => (
                <li key={idx}>
                  <code className="ff-mono">[{adv.code}]</code> {adv.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {/* Metadata Editor */}
      <section className="ff-card">
        <h2 className="ff-card-title" style={{ marginBottom: '0.75rem' }}>
          Workflow Draft Metadata
        </h2>
        <div className="ff-grid-two">
          <div className="ff-field">
            <label className="ff-label" htmlFor="wf-edit-name">
              Workflow Name
            </label>
            <input
              id="wf-edit-name"
              type="text"
              className="ff-input"
              value={draftName}
              disabled={!canMutate || saving}
              onChange={(e) => {
                setDraftName(e.target.value);
                setDirty(true);
              }}
            />
          </div>
          <div className="ff-field">
            <label className="ff-label" htmlFor="wf-edit-desc">
              Description
            </label>
            <input
              id="wf-edit-desc"
              type="text"
              className="ff-input"
              value={draftDescription}
              disabled={!canMutate || saving}
              placeholder="Optional summary"
              onChange={(e) => {
                setDraftDescription(e.target.value);
                setDirty(true);
              }}
            />
          </div>
        </div>
      </section>

      {/* Modular Visual Workflow Editor */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
        <h2 className="ff-card-title">Draft Graph Editor (Mutable)</h2>
        <WorkflowEditor
          graph={draftGraph}
          readOnly={!canMutate}
          dirty={dirty}
          saving={saving}
          onChangeGraph={(next) => {
            setDraftGraph(next);
            setDirty(true);
          }}
          onSaveDraft={handleSaveDraft}
          onClearDraft={handleClearDraft}
        />
      </section>

      {/* Published Version History & Execution Initiation */}
      <div className="ff-grid-two" style={{ alignItems: 'start' }}>
        <section className="ff-card">
          <div className="ff-card-header">
            <h2 className="ff-card-title">Published Versions (Immutable Snapshots)</h2>
            <span className="ff-badge">{versions.length}</span>
          </div>
          {versions.length === 0 ? (
            <p style={{ fontSize: '0.85rem', color: 'var(--ff-text-secondary)' }}>
              No published versions yet. Author a valid INPUT &rarr; OUTPUT DAG and click Publish
              Saved Draft.
            </p>
          ) : (
            <div className="ff-table-wrap">
              <table className="ff-table">
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Published</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {[...versions]
                    .sort((a, b) => b.versionNumber - a.versionNumber)
                    .map((ver) => (
                      <tr key={ver.id}>
                        <td>
                          <span className="ff-mono" style={{ fontWeight: 600 }}>
                            v{ver.versionNumber}
                          </span>
                          {latestVersion?.id === ver.id ? (
                            <span style={{ marginLeft: '0.45rem' }}>
                              <StatusBadge label="Latest" tone="success" />
                            </span>
                          ) : null}
                        </td>
                        <td style={{ fontSize: '0.78rem', color: 'var(--ff-text-secondary)' }}>
                          {formatDateTime(ver.createdAt)}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <Link
                            href={`/app/workflows/${workflow.id}/versions/${ver.id}`}
                            className="ff-btn ff-btn-sm"
                          >
                            Inspect Snapshot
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
            <h2 className="ff-card-title">Start Execution Request</h2>
            <StatusBadge label="Async Outbox (202)" tone="accent" />
          </div>
          <ExecutionLaunchCard
            key={workflow.id}
            workspaceId={activeWorkspace.id}
            workflowId={workflow.id}
            versions={versions}
            defaultVersionId={latestVersion?.id}
            initialInputJson={suggestedInputJson}
            canStart={canMutate}
          />
        </section>
      </div>
    </div>
  );
}
