'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import {
  LlmInvocationResultSchema,
  type ExecutionDetailDto,
  type ExecutionEventDto,
  type ExecutionStatusDto,
  type LlmInvocationResult,
  type NodeExecutionSummaryDto,
} from '@flowforge/contracts';
import { EmptyState, ErrorAlert, LoadingState, StatusBadge } from '../../../../components/ui';
import { useAuth } from '../../../../lib/auth-context';
import { extractErrorMessage } from '../../../../lib/errors';
import { formatDateTime, formatJson } from '../../../../lib/formatters';
import { useWorkspace } from '../../../../lib/workspace-context';

const TERMINAL_EXECUTION_STATUSES: ReadonlySet<ExecutionStatusDto> = new Set([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);

const POLL_BACKOFF_DELAYS_MS = [1_500, 2_000, 3_000, 5_000] as const;
const MAX_AUTO_POLL_ATTEMPTS = 60;

function extractLlmResult(output: unknown): LlmInvocationResult | null {
  const direct = LlmInvocationResultSchema.safeParse(output);
  if (direct.success) {
    return direct.data;
  }
  if (typeof output === 'object' && output !== null && !Array.isArray(output)) {
    for (const value of Object.values(output as Record<string, unknown>)) {
      const nested = LlmInvocationResultSchema.safeParse(value);
      if (nested.success) {
        return nested.data;
      }
    }
  }
  return null;
}

function isLlmOutcomeUnknownError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || Array.isArray(error)) {
    return false;
  }
  return (error as { code?: unknown }).code === 'LLM_OUTCOME_UNKNOWN';
}

export default function ExecutionDetailPage() {
  const params = useParams<{ executionId: string }>();
  const executionId = params?.executionId ?? '';

  const { apiClient } = useAuth();
  const { activeWorkspace } = useWorkspace();

  const [execution, setExecution] = useState<ExecutionDetailDto | null>(null);
  const [nodeCheckpoints, setNodeCheckpoints] = useState<readonly NodeExecutionSummaryDto[]>([]);
  const [events, setEvents] = useState<readonly ExecutionEventDto[]>([]);
  const [eventsNextCursor, setEventsNextCursor] = useState<string | null>(null);
  const [eventsHasMore, setEventsHasMore] = useState(false);
  const [nodeIdFilter, setNodeIdFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [pollWarning, setPollWarning] = useState<string | null>(null);
  const [pollingExhausted, setPollingExhausted] = useState(false);

  const [refreshTick, setRefreshTick] = useState(0);
  const pollAttemptRef = useRef(0);
  const inFlightRequestIdRef = useRef<number | null>(null);
  const latestRequestSeqRef = useRef(0);
  const queuedFetchRef = useRef<{
    readonly reason: 'manual' | 'filter';
    readonly nodeId: string;
  } | null>(null);
  const mountedRef = useRef(true);
  const eventsExpandedRef = useRef(false);
  const eventsHasMoreRef = useRef(false);
  const lastLoadedEventIdRef = useRef<string | null>(null);
  const runFetchRef = useRef<
    ((reason: 'initial' | 'manual' | 'filter' | 'poll', targetNodeId: string) => void) | null
  >(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queuedFetchRef.current = null;
    };
  }, []);

  useEffect(() => {
    const startFetch = (
      reason: 'initial' | 'manual' | 'filter' | 'poll',
      targetNodeId: string,
    ): void => {
      if (!activeWorkspace || !executionId) {
        return;
      }

      if (inFlightRequestIdRef.current !== null) {
        if (reason === 'manual' || reason === 'filter') {
          latestRequestSeqRef.current += 1;
          queuedFetchRef.current = { reason, nodeId: targetNodeId };
        }
        return;
      }

      const requestId = latestRequestSeqRef.current + 1;
      latestRequestSeqRef.current = requestId;
      inFlightRequestIdRef.current = requestId;

      const isPoll = reason === 'poll';
      const trimmedNode = targetNodeId.trim();
      const preserveExpanded = isPoll && eventsExpandedRef.current;

      if (!isPoll) {
        eventsExpandedRef.current = false;
        if (reason === 'manual' || reason === 'filter') {
          setRefreshing(true);
        } else {
          setLoading(true);
        }
        setError(null);
        setPollWarning(null);
      } else {
        pollAttemptRef.current += 1;
      }

      const shouldFetchTailEvents =
        preserveExpanded && !eventsHasMoreRef.current && lastLoadedEventIdRef.current !== null;
      const shouldFetchEvents = !preserveExpanded || shouldFetchTailEvents;
      const tailCursor = shouldFetchTailEvents ? lastLoadedEventIdRef.current : null;

      void Promise.all([
        apiClient.getExecution(activeWorkspace.id, executionId),
        apiClient.listExecutionNodes(activeWorkspace.id, executionId, { limit: 100 }),
        shouldFetchEvents
          ? apiClient
              .listExecutionEvents(activeWorkspace.id, executionId, {
                limit: 50,
                ...(tailCursor !== null ? { cursor: tailCursor } : {}),
                ...(trimmedNode.length > 0 ? { nodeId: trimmedNode } : {}),
              })
              .then((eventList) => ({
                mode: tailCursor !== null ? ('append' as const) : ('replace' as const),
                items: eventList.items,
                nextCursor: eventList.nextCursor,
                hasMore: eventList.hasMore,
              }))
          : Promise.resolve({ mode: 'skip' as const }),
      ])
        .then(([detail, nodesList, eventUpdate]) => {
          if (!mountedRef.current || requestId !== latestRequestSeqRef.current) {
            return;
          }
          setExecution(detail);
          setNodeCheckpoints(nodesList.items);
          setPollWarning(null);

          if (eventUpdate.mode === 'replace') {
            setEvents(eventUpdate.items);
            setEventsNextCursor(eventUpdate.nextCursor);
            setEventsHasMore(eventUpdate.hasMore);
            eventsHasMoreRef.current = eventUpdate.hasMore;
            lastLoadedEventIdRef.current =
              eventUpdate.items[eventUpdate.items.length - 1]?.id ?? null;
          } else if (eventUpdate.mode === 'append' && eventUpdate.items.length > 0) {
            setEvents((prev) => {
              const seen = new Set(prev.map((item) => item.id));
              const merged = [...prev, ...eventUpdate.items.filter((item) => !seen.has(item.id))];
              lastLoadedEventIdRef.current = merged[merged.length - 1]?.id ?? null;
              return merged;
            });
            setEventsNextCursor(eventUpdate.nextCursor);
            setEventsHasMore(eventUpdate.hasMore);
            eventsHasMoreRef.current = eventUpdate.hasMore;
          }
        })
        .catch((err) => {
          if (!mountedRef.current || requestId !== latestRequestSeqRef.current) {
            return;
          }
          if (isPoll) {
            setPollWarning(
              `Temporary status refresh failure (${extractErrorMessage(err)}). Retrying automatically...`,
            );
          } else {
            setError(err);
          }
        })
        .finally(() => {
          if (inFlightRequestIdRef.current === requestId) {
            inFlightRequestIdRef.current = null;
          }
          if (!mountedRef.current) {
            return;
          }
          if (!isPoll && requestId === latestRequestSeqRef.current) {
            setLoading(false);
            setRefreshing(false);
          }
          const queued = queuedFetchRef.current;
          if (queued !== null && inFlightRequestIdRef.current === null) {
            queuedFetchRef.current = null;
            startFetch(queued.reason, queued.nodeId);
          }
        });
    };

    runFetchRef.current = startFetch;
  }, [apiClient, activeWorkspace, executionId]);

  const prevFilterRef = useRef(nodeIdFilter);

  useEffect(() => {
    const isFilterChange = prevFilterRef.current !== nodeIdFilter;
    prevFilterRef.current = nodeIdFilter;
    const reason: 'initial' | 'manual' | 'filter' =
      refreshTick > 0 ? 'manual' : isFilterChange ? 'filter' : 'initial';
    void Promise.resolve().then(() => {
      if (mountedRef.current) {
        runFetchRef.current?.(reason, nodeIdFilter);
      }
    });
  }, [activeWorkspace, executionId, nodeIdFilter, refreshTick]);

  const currentStatus = execution?.status ?? null;
  const shouldPoll =
    Boolean(activeWorkspace && executionId) &&
    currentStatus !== null &&
    !TERMINAL_EXECUTION_STATUSES.has(currentStatus) &&
    !pollingExhausted;

  useEffect(() => {
    if (!shouldPoll || !activeWorkspace || !executionId) {
      return;
    }

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      if (cancelled || pollAttemptRef.current >= MAX_AUTO_POLL_ATTEMPTS) {
        if (!cancelled && pollAttemptRef.current >= MAX_AUTO_POLL_ATTEMPTS) {
          setPollingExhausted(true);
        }
        return;
      }

      const delayIndex = Math.min(pollAttemptRef.current, POLL_BACKOFF_DELAYS_MS.length - 1);
      const delayMs = POLL_BACKOFF_DELAYS_MS[delayIndex] ?? 3_000;

      timerId = setTimeout(() => {
        timerId = null;
        if (cancelled) {
          return;
        }
        runFetchRef.current?.('poll', nodeIdFilter);
        scheduleNext();
      }, delayMs);
    };

    scheduleNext();

    return () => {
      cancelled = true;
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [shouldPoll, apiClient, activeWorkspace, executionId, nodeIdFilter]);

  const handleManualRefresh = () => {
    pollAttemptRef.current = 0;
    setPollingExhausted(false);
    setRefreshTick((n) => n + 1);
  };

  const handleLoadMoreEvents = async () => {
    if (
      !activeWorkspace ||
      !executionId ||
      !eventsNextCursor ||
      inFlightRequestIdRef.current !== null
    ) {
      return;
    }
    const requestId = latestRequestSeqRef.current + 1;
    latestRequestSeqRef.current = requestId;
    inFlightRequestIdRef.current = requestId;
    setRefreshing(true);
    try {
      const trimmedNode = nodeIdFilter.trim();
      const more = await apiClient.listExecutionEvents(activeWorkspace.id, executionId, {
        limit: 50,
        cursor: eventsNextCursor,
        ...(trimmedNode.length > 0 ? { nodeId: trimmedNode } : {}),
      });
      if (!mountedRef.current || requestId !== latestRequestSeqRef.current) {
        return;
      }
      eventsExpandedRef.current = true;
      setEvents((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const merged = [...prev, ...more.items.filter((item) => !seen.has(item.id))];
        lastLoadedEventIdRef.current = merged[merged.length - 1]?.id ?? null;
        return merged;
      });
      setEventsNextCursor(more.nextCursor);
      setEventsHasMore(more.hasMore);
      eventsHasMoreRef.current = more.hasMore;
    } catch (err) {
      if (mountedRef.current && requestId === latestRequestSeqRef.current) {
        setError(err);
      }
    } finally {
      if (inFlightRequestIdRef.current === requestId) {
        inFlightRequestIdRef.current = null;
      }
      if (mountedRef.current) {
        setRefreshing(false);
        const queued = queuedFetchRef.current;
        if (queued !== null && inFlightRequestIdRef.current === null) {
          queuedFetchRef.current = null;
          runFetchRef.current?.(queued.reason, queued.nodeId);
        }
      }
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
          onClick={handleManualRefresh}
          disabled={refreshing}
        >
          {refreshing ? 'Refreshing...' : 'Refresh Status & Events'}
        </button>
      </div>

      {execution.status === 'PENDING' ? (
        <div className="ff-alert" data-tone="info" role="status">
          <strong>Queued for Asynchronous Execution (PENDING)</strong>
          <span>
            This execution request was accepted (HTTP 202) and persisted atomically alongside its
            OutboxEvent. Waiting for the outbox relay and worker consumer to start execution
            {shouldPoll ? ' (polling for live updates).' : '.'}
          </span>
        </div>
      ) : null}

      {execution.status === 'RUNNING' ? (
        <div className="ff-alert" data-tone="info" role="status">
          <strong>Workflow Execution Running (RUNNING)</strong>
          <span>
            A worker has claimed this execution and is running deterministic nodes against the
            immutable published snapshot
            {shouldPoll ? ' (polling for live progress).' : '.'}
          </span>
        </div>
      ) : null}

      {execution.status === 'COMPLETED' ? (
        <div className="ff-alert" data-tone="success" role="status">
          <strong>Execution Completed (COMPLETED)</strong>
          <span>
            All nodes finished cleanly and the final output payload was persisted by the worker.
          </span>
        </div>
      ) : null}

      {execution.status === 'FAILED' ? (
        <div
          className="ff-alert"
          data-tone={isLlmOutcomeUnknownError(execution.error) ? 'warning' : 'error'}
          role="alert"
        >
          <strong>
            {isLlmOutcomeUnknownError(execution.error)
              ? 'Ambiguous LLM Provider Outcome (Automatic Retry Disabled)'
              : 'Execution Failed (FAILED)'}
          </strong>
          <span>
            {isLlmOutcomeUnknownError(execution.error)
              ? 'The worker could not confirm whether Gemini finished processing the request (for example due to timeout, disconnect, or crash). Automatic retry was suppressed to avoid duplicate provider charges. Start a new execution only if you intentionally want a fresh call.'
              : 'Execution halted with a persisted failure record. Inspect the persisted error details and node checkpoints below.'}
          </span>
        </div>
      ) : null}

      {(() => {
        const llmResult = extractLlmResult(execution.output);
        if (!llmResult) {
          return null;
        }
        return (
          <section className="ff-card" aria-label="LLM Generated Output">
            <div className="ff-card-header">
              <h2 className="ff-card-title">LLM Response</h2>
              <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                <StatusBadge label={`provider: ${llmResult.provider}`} tone="accent" />
                <StatusBadge label={`model: ${llmResult.model}`} />
                {llmResult.status ? <StatusBadge label={llmResult.status} /> : null}
              </div>
            </div>
            <pre className="ff-code-block" style={{ whiteSpace: 'pre-wrap' }}>
              {llmResult.text}
            </pre>
            {llmResult.usage ? (
              <div
                style={{
                  display: 'flex',
                  gap: '1rem',
                  flexWrap: 'wrap',
                  marginTop: '0.65rem',
                  fontSize: '0.8rem',
                  color: 'var(--ff-text-secondary)',
                }}
              >
                {llmResult.usage.inputTokens !== undefined ? (
                  <span className="ff-mono">Input tokens: {llmResult.usage.inputTokens}</span>
                ) : null}
                {llmResult.usage.outputTokens !== undefined ? (
                  <span className="ff-mono">Output tokens: {llmResult.usage.outputTokens}</span>
                ) : null}
                {llmResult.usage.totalTokens !== undefined ? (
                  <span className="ff-mono">Total tokens: {llmResult.usage.totalTokens}</span>
                ) : null}
              </div>
            ) : null}
          </section>
        );
      })()}

      {pollWarning ? (
        <div className="ff-alert" data-tone="warning" role="status">
          <span>{pollWarning}</span>
        </div>
      ) : null}

      {pollingExhausted && !TERMINAL_EXECUTION_STATUSES.has(execution.status) ? (
        <div className="ff-alert" data-tone="warning" role="status">
          <span>
            Automatic polling paused after {MAX_AUTO_POLL_ATTEMPTS} checks. Click Refresh Status
            &amp; Events to check again.
          </span>
        </div>
      ) : null}

      {/* Persisted Node Checkpoints */}
      <section className="ff-card">
        <div className="ff-card-header">
          <h2 className="ff-card-title">Node Checkpoints</h2>
          <span className="ff-badge">{nodeCheckpoints.length}</span>
        </div>

        {nodeCheckpoints.length === 0 ? (
          <EmptyState
            title="No node checkpoints recorded yet"
            description="Persisted NodeExecution states appear here as the worker starts and completes each node."
          />
        ) : (
          <div className="ff-table-wrap">
            <table className="ff-table">
              <thead>
                <tr>
                  <th>Node ID</th>
                  <th>Type</th>
                  <th>Status</th>
                  <th>Attempt</th>
                  <th>Started</th>
                  <th>Completed</th>
                </tr>
              </thead>
              <tbody>
                {nodeCheckpoints.map((node) => (
                  <tr key={node.id}>
                    <td className="ff-mono" style={{ fontWeight: 600 }}>
                      {node.nodeId}
                    </td>
                    <td className="ff-mono">{node.nodeType}</td>
                    <td>
                      <StatusBadge label={node.status} />
                    </td>
                    <td className="ff-mono">#{node.attempt}</td>
                    <td style={{ fontSize: '0.78rem', color: 'var(--ff-text-secondary)' }}>
                      {formatDateTime(node.startedAt)}
                    </td>
                    <td style={{ fontSize: '0.78rem', color: 'var(--ff-text-secondary)' }}>
                      {formatDateTime(node.completedAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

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
