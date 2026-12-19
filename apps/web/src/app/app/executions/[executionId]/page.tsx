'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { ExecutionDetailDto, ExecutionEventDto } from '@flowforge/contracts';
import { EmptyState, ErrorAlert, LoadingState, StatusBadge } from '../../../../components/ui';
import { useAuth } from '../../../../lib/auth-context';
import { formatDateTime, formatJson } from '../../../../lib/formatters';
import { useWorkspace } from '../../../../lib/workspace-context';

export default function ExecutionDetailPage() {
  const params = useParams<{ executionId: string }>();
  const executionId = params?.executionId ?? '';

  const { apiClient } = useAuth();
  const { activeWorkspace } = useWorkspace();

  const [execution, setExecution] = useState<ExecutionDetailDto | null>(null);
  const [events, setEvents] = useState<readonly ExecutionEventDto[]>([]);
  const [eventsNextCursor, setEventsNextCursor] = useState<string | null>(null);
  const [eventsHasMore, setEventsHasMore] = useState(false);
  const [nodeIdFilter, setNodeIdFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(() => {
        if (!activeWorkspace || !executionId) {
          return null;
        }
        if (active) {
          if (refreshTick > 0) {
            setRefreshing(true);
          } else {
            setLoading(true);
          }
          setError(null);
        }
        const trimmedNode = nodeIdFilter.trim();
        return Promise.all([
          apiClient.getExecution(activeWorkspace.id, executionId),
          apiClient.listExecutionEvents(activeWorkspace.id, executionId, {
            limit: 50,
            ...(trimmedNode.length > 0 ? { nodeId: trimmedNode } : {}),
          }),
        ]);
      })
      .then((res) => {
        if (!active || !res) {
          return;
        }
        const [detail, eventList] = res;
        setExecution(detail);
        setEvents(eventList.items);
        setEventsNextCursor(eventList.nextCursor);
        setEventsHasMore(eventList.hasMore);
      })
      .catch((err) => {
        if (active) {
          setError(err);
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
          setRefreshing(false);
        }
      });

    return () => {
      active = false;
    };
  }, [apiClient, activeWorkspace, executionId, nodeIdFilter, refreshTick]);

  const handleLoadMoreEvents = async () => {
    if (!activeWorkspace || !executionId || !eventsNextCursor) return;
    setRefreshing(true);
    try {
      const trimmedNode = nodeIdFilter.trim();
      const more = await apiClient.listExecutionEvents(activeWorkspace.id, executionId, {
        limit: 50,
        cursor: eventsNextCursor,
        ...(trimmedNode.length > 0 ? { nodeId: trimmedNode } : {}),
      });
      setEvents((prev) => [...prev, ...more.items]);
      setEventsNextCursor(more.nextCursor);
      setEventsHasMore(more.hasMore);
    } catch (err) {
      setError(err);
    } finally {
      setRefreshing(false);
    }
  };

  if (!activeWorkspace) {
    return (
      <EmptyState
        title="No workspace selected"
        description="Select the workspace owning this execution to inspect its details."
      />
    );
  }

  if (loading) {
    return <LoadingState message="Loading execution details and event timeline..." />;
  }

  if (error || !execution) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        <ErrorAlert error={error ?? 'Execution was not found.'} title="Failed to load execution" />
        <Link href="/app/executions" className="ff-btn ff-btn-sm">
          &larr; Back to Executions
        </Link>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <div className="ff-page-header">
        <div>
          <Link
            href="/app/executions"
            style={{ fontSize: '0.8rem', color: 'var(--ff-accent-text)' }}
          >
            &larr; Executions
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
            <h1 className="ff-page-title ff-mono">{execution.id}</h1>
            <StatusBadge label={execution.status} />
          </div>
          <p className="ff-page-subtitle ff-mono">
            workflow:{' '}
            <Link
              href={`/app/workflows/${execution.workflowId}`}
              style={{ color: 'var(--ff-accent-text)' }}
            >
              {execution.workflowId}
            </Link>{' '}
            &bull; version:{' '}
            <Link
              href={`/app/workflows/${execution.workflowId}/versions/${execution.workflowVersionId}`}
              style={{ color: 'var(--ff-accent-text)' }}
            >
              {execution.workflowVersionId}
            </Link>
          </p>
        </div>

        <button
          type="button"
          className="ff-btn ff-btn-sm"
          onClick={() => setRefreshTick((n) => n + 1)}
          disabled={refreshing}
        >
          {refreshing ? 'Refreshing...' : 'Refresh Status & Events'}
        </button>
      </div>

      {execution.status === 'PENDING' ? (
        <div className="ff-alert" data-tone="warning" role="status">
          <strong>Awaiting Outbox Dispatch (PENDING)</strong>
          <span>
            This execution request was accepted (HTTP 202) and persisted atomically alongside its
            OutboxEvent. Asynchronous worker dispatch is not yet enabled, so node execution has not
            begun.
          </span>
        </div>
      ) : null}

      <div className="ff-grid-two" style={{ alignItems: 'start' }}>
        <section className="ff-card">
          <h2 className="ff-card-title" style={{ marginBottom: '0.75rem' }}>
            Execution Metadata &amp; Payloads
          </h2>
          <dl
            style={{
              display: 'grid',
              gridTemplateColumns: '130px minmax(0, 1fr)',
              rowGap: '0.45rem',
              columnGap: '0.75rem',
              fontSize: '0.84rem',
              marginBottom: '1rem',
            }}
          >
            <dt style={{ color: 'var(--ff-text-muted)' }}>Status</dt>
            <dd>
              <StatusBadge label={execution.status} />
            </dd>
            <dt style={{ color: 'var(--ff-text-muted)' }}>Trigger Type</dt>
            <dd className="ff-mono">{execution.triggerType}</dd>
            <dt style={{ color: 'var(--ff-text-muted)' }}>Created At</dt>
            <dd>{formatDateTime(execution.createdAt)}</dd>
            <dt style={{ color: 'var(--ff-text-muted)' }}>Started At</dt>
            <dd>{formatDateTime(execution.startedAt)}</dd>
            <dt style={{ color: 'var(--ff-text-muted)' }}>Completed At</dt>
            <dd>{formatDateTime(execution.completedAt)}</dd>
          </dl>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <div>
              <span className="ff-label" style={{ display: 'block', marginBottom: '0.3rem' }}>
                Input Payload
              </span>
              <pre className="ff-code-block">{formatJson(execution.input)}</pre>
            </div>

            <div>
              <span className="ff-label" style={{ display: 'block', marginBottom: '0.3rem' }}>
                Output Payload
              </span>
              <pre className="ff-code-block">{formatJson(execution.output)}</pre>
            </div>

            {execution.error !== null ? (
              <div>
                <span
                  className="ff-label"
                  style={{ display: 'block', marginBottom: '0.3rem', color: '#f87171' }}
                >
                  Persisted Error
                </span>
                <pre className="ff-code-block">{formatJson(execution.error)}</pre>
              </div>
            ) : null}
          </div>
        </section>

        <section className="ff-card">
          <div className="ff-card-header">
            <h2 className="ff-card-title">Execution Event Timeline</h2>
            <span className="ff-badge">{events.length}</span>
          </div>

          <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.85rem' }}>
            <input
              type="text"
              aria-label="Filter events by nodeId"
              className="ff-input ff-mono"
              placeholder="Filter by nodeId (optional)"
              value={nodeIdFilter}
              onChange={(e) => setNodeIdFilter(e.target.value)}
            />
          </div>

          {events.length === 0 ? (
            <EmptyState
              title="No execution events recorded yet"
              description="ExecutionEvent entries are appended sequentially once a worker begins executing this run."
            />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
              {events.map((ev) => (
                <div
                  key={ev.id}
                  className="ff-card ff-card-compact"
                  style={{ background: 'var(--ff-bg-subtle)' }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.5rem',
                      marginBottom: '0.4rem',
                      flexWrap: 'wrap',
                    }}
                  >
                    <span className="ff-mono" style={{ fontWeight: 600, fontSize: '0.82rem' }}>
                      #{ev.sequence} &bull; {ev.type}
                    </span>
                    <span style={{ fontSize: '0.75rem', color: 'var(--ff-text-muted)' }}>
                      {formatDateTime(ev.createdAt)}
                    </span>
                  </div>
                  <pre className="ff-code-block">{formatJson(ev.payload)}</pre>
                </div>
              ))}

              {eventsHasMore && eventsNextCursor ? (
                <button
                  type="button"
                  className="ff-btn ff-btn-sm"
                  onClick={() => {
                    void handleLoadMoreEvents();
                  }}
                  disabled={refreshing}
                >
                  {refreshing ? 'Loading...' : 'Load more events'}
                </button>
              ) : null}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
