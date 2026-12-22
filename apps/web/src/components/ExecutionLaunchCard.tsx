'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  CreateExecutionRequestSchema,
  ExecutionIdempotencyKeySchema,
  type WorkflowVersionSummaryDto,
} from '@flowforge/contracts';
import {
  validateWorkflowRuntimeCompatibility,
  type WorkflowRuntimeCompatibilityResult,
} from '@flowforge/workflow-core';
import { useAuth } from '../lib/auth-context';
import { ApiClientError } from '../lib/errors';
import { formatDateTime } from '../lib/formatters';
import { ErrorAlert, StatusBadge } from './ui';

function createFreshIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `ui-${crypto.randomUUID()}`;
  }
  return `ui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

type InputMode = 'json' | 'omit' | 'null';

type VersionCompatibilityEntry =
  | { readonly state: 'loaded'; readonly result: WorkflowRuntimeCompatibilityResult }
  | { readonly state: 'error'; readonly message: string };

export function ExecutionLaunchCard({
  workspaceId,
  workflowId,
  versions,
  defaultVersionId,
  initialInputJson = '{}',
  canStart,
}: {
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly versions: readonly WorkflowVersionSummaryDto[];
  readonly defaultVersionId?: string | undefined;
  readonly initialInputJson?: string | undefined;
  readonly canStart: boolean;
}) {
  const router = useRouter();
  const { apiClient } = useAuth();

  const sortedVersions = useMemo(
    () => [...versions].sort((a, b) => b.versionNumber - a.versionNumber),
    [versions],
  );

  const [selectedVersionId, setSelectedVersionId] = useState(
    defaultVersionId ?? sortedVersions[0]?.id ?? '',
  );
  const [inputMode, setInputMode] = useState<InputMode>('json');
  const [rawJsonInput, setRawJsonInput] = useState(initialInputJson);
  const [idempotencyKey, setIdempotencyKey] = useState(() => createFreshIdempotencyKey());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [acceptedResult, setAcceptedResult] = useState<{
    readonly executionId: string;
    readonly executionStatus: string;
    readonly outboxEventId: string;
    readonly idempotencyStatus: string;
  } | null>(null);
  const [compatibilityCache, setCompatibilityCache] = useState<
    Record<string, VersionCompatibilityEntry>
  >({});
  const requestSeqRef = useRef(0);
  const inFlightSeqByVersionRef = useRef<Map<string, number>>(new Map());

  const effectiveVersionId = sortedVersions.some((v) => v.id === selectedVersionId)
    ? selectedVersionId
    : defaultVersionId && sortedVersions.some((v) => v.id === defaultVersionId)
      ? defaultVersionId
      : (sortedVersions[0]?.id ?? '');

  const cachedCompatibility = effectiveVersionId
    ? compatibilityCache[effectiveVersionId]
    : undefined;

  useEffect(() => {
    if (!canStart || !effectiveVersionId || cachedCompatibility !== undefined) {
      return;
    }
    if (inFlightSeqByVersionRef.current.has(effectiveVersionId)) {
      return;
    }

    let cancelled = false;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    const inFlightMap = inFlightSeqByVersionRef.current;
    inFlightMap.set(effectiveVersionId, seq);

    void apiClient
      .getWorkflowVersion(workspaceId, workflowId, effectiveVersionId)
      .then((versionDetail) => {
        if (cancelled || requestSeqRef.current !== seq) {
          return;
        }
        const result = validateWorkflowRuntimeCompatibility(versionDetail.definition);
        setCompatibilityCache((prev) => ({
          ...prev,
          [effectiveVersionId]: { state: 'loaded', result },
        }));
      })
      .catch((err) => {
        if (cancelled || requestSeqRef.current !== seq) {
          return;
        }
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : 'Unable to verify runtime compatibility for the selected published version.';
        setCompatibilityCache((prev) => ({
          ...prev,
          [effectiveVersionId]: { state: 'error', message },
        }));
      })
      .finally(() => {
        if (inFlightMap.get(effectiveVersionId) === seq) {
          inFlightMap.delete(effectiveVersionId);
        }
      });

    return () => {
      cancelled = true;
      if (inFlightMap.get(effectiveVersionId) === seq) {
        inFlightMap.delete(effectiveVersionId);
      }
    };
  }, [apiClient, canStart, effectiveVersionId, cachedCompatibility, workflowId, workspaceId]);

  if (!canStart) {
    return (
      <div className="ff-alert" data-tone="info">
        <span>
          Your role is <strong>MEMBER</strong>. Execution initiation requires <strong>OWNER</strong>{' '}
          or <strong>ADMIN</strong> permissions.
        </span>
      </div>
    );
  }

  if (sortedVersions.length === 0) {
    return (
      <div className="ff-alert" data-tone="warning">
        <span>
          Publish at least one immutable workflow version before submitting an execution request.
        </span>
      </div>
    );
  }

  const isCompatibilityLoading = cachedCompatibility === undefined;
  const isCompatibilityError = cachedCompatibility?.state === 'error';
  const compatibilityResult =
    cachedCompatibility?.state === 'loaded' ? cachedCompatibility.result : null;
  const isRuntimeUnsupported = compatibilityResult?.status === 'incompatible';
  const submitDisabled =
    submitting || isCompatibilityLoading || isCompatibilityError || isRuntimeUnsupported;

  const handleRetryCompatibility = () => {
    if (
      !effectiveVersionId ||
      submitting ||
      cachedCompatibility?.state !== 'error' ||
      inFlightSeqByVersionRef.current.has(effectiveVersionId)
    ) {
      return;
    }
    setCompatibilityCache((prev) => {
      if (prev[effectiveVersionId]?.state !== 'error') {
        return prev;
      }
      const next = { ...prev };
      delete next[effectiveVersionId];
      return next;
    });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setAcceptedResult(null);

    if (isRuntimeUnsupported) {
      setError(
        new ApiClientError(
          422,
          'Unprocessable Entity',
          compatibilityResult.issues[0]?.message ??
            'Selected published version is not supported by the current execution runtime.',
          compatibilityResult.issues.map((issue) => ({ path: issue.path, message: issue.message })),
          'WORKFLOW_RUNTIME_UNSUPPORTED',
        ),
      );
      return;
    }

    if (isCompatibilityLoading || isCompatibilityError) {
      return;
    }

    const parsedKey = ExecutionIdempotencyKeySchema.safeParse(idempotencyKey);
    if (!parsedKey.success) {
      setError(
        new ApiClientError(
          400,
          'Validation Failed',
          'Invalid Idempotency-Key format.',
          parsedKey.error.issues.map((issue) => ({
            path: ['idempotencyKey'],
            message: issue.message,
          })),
        ),
      );
      return;
    }

    let parsedInput: unknown;
    if (inputMode === 'json') {
      try {
        parsedInput = JSON.parse(rawJsonInput) as unknown;
      } catch {
        setError(
          new ApiClientError(400, 'Validation Failed', 'Execution input must be valid JSON.', [
            { path: ['input'], message: 'Malformed JSON syntax in input payload.' },
          ]),
        );
        return;
      }
    } else if (inputMode === 'null') {
      parsedInput = null;
    }

    const requestBody = {
      workflowVersionId: effectiveVersionId,
      triggerType: 'MANUAL' as const,
      ...(inputMode !== 'omit' ? { input: parsedInput } : {}),
    };

    const validatedBody = CreateExecutionRequestSchema.safeParse(requestBody);
    if (!validatedBody.success) {
      setError(
        new ApiClientError(
          400,
          'Validation Failed',
          'Invalid execution launch parameters.',
          validatedBody.error.issues.map((issue) => ({
            path: issue.path.filter(
              (s): s is string | number => typeof s === 'string' || typeof s === 'number',
            ),
            message: issue.message,
          })),
        ),
      );
      return;
    }

    setSubmitting(true);
    try {
      const response = await apiClient.createExecution(
        workspaceId,
        workflowId,
        parsedKey.data,
        validatedBody.data,
      );
      setAcceptedResult({
        executionId: response.execution.id,
        executionStatus: response.execution.status,
        outboxEventId: response.outboxEventId,
        idempotencyStatus: response.idempotencyStatus,
      });
      setIdempotencyKey(createFreshIdempotencyKey());
      router.push(`/app/executions/${response.execution.id}`);
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        void handleSubmit(e);
      }}
      style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}
      noValidate
    >
      <ErrorAlert error={error} />

      {acceptedResult ? (
        <div className="ff-alert" data-tone="success" role="status">
          <strong>Execution Request Accepted (HTTP 202)</strong>
          <span className="ff-mono" style={{ fontSize: '0.8rem' }}>
            executionId: {acceptedResult.executionId} &bull; status:{' '}
            {acceptedResult.executionStatus} &bull; {acceptedResult.idempotencyStatus}
          </span>
        </div>
      ) : null}

      <div className="ff-field">
        <label className="ff-label" htmlFor="exec-version-select">
          Target Published Version (Immutable)
        </label>
        <select
          id="exec-version-select"
          className="ff-select"
          value={effectiveVersionId}
          disabled={submitting}
          onChange={(e) => {
            setSelectedVersionId(e.target.value);
            setError(null);
            setAcceptedResult(null);
            setIdempotencyKey(createFreshIdempotencyKey());
          }}
        >
          {sortedVersions.map((ver) => (
            <option key={ver.id} value={ver.id}>
              v{ver.versionNumber} ({formatDateTime(ver.createdAt)})
            </option>
          ))}
        </select>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', marginTop: '0.2rem' }}>
          {isCompatibilityLoading ? (
            <StatusBadge label="Checking Runtime Compatibility..." tone="neutral" />
          ) : isCompatibilityError ? (
            <StatusBadge label="Compatibility Check Failed" tone="danger" />
          ) : compatibilityResult?.status === 'compatible' ? (
            <StatusBadge label="Runtime Compatible" tone="success" />
          ) : (
            <StatusBadge label="Runtime Unsupported" tone="warning" />
          )}
        </div>
      </div>

      {isCompatibilityError && cachedCompatibility?.state === 'error' ? (
        <div className="ff-alert" data-tone="error" role="alert">
          <strong>Unable to verify selected version compatibility</strong>
          <span>{cachedCompatibility.message}</span>
          <div>
            <button
              type="button"
              className="ff-btn ff-btn-sm"
              disabled={submitting || isCompatibilityLoading}
              onClick={handleRetryCompatibility}
            >
              Retry Compatibility Check
            </button>
          </div>
        </div>
      ) : null}

      {isRuntimeUnsupported && compatibilityResult ? (
        <div className="ff-alert" data-tone="warning" role="alert">
          <strong>Selected Published Version Is Not Runtime Compatible</strong>
          <span>
            This version is saved and immutable, but cannot be executed by the current linear
            runtime.
          </span>
          <ul style={{ paddingLeft: '1.1rem', fontSize: '0.8rem' }}>
            {compatibilityResult.issues.map((issue, idx) => (
              <li key={`${issue.code}-${idx}`}>
                <code className="ff-mono">[{issue.code}]</code> {issue.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="ff-field">
        <label className="ff-label" htmlFor="exec-input-mode">
          Execution Input Mode
        </label>
        <select
          id="exec-input-mode"
          className="ff-select"
          value={inputMode}
          disabled={submitting}
          onChange={(e) => {
            setInputMode(e.target.value as InputMode);
            setIdempotencyKey(createFreshIdempotencyKey());
          }}
        >
          <option value="json">JSON Object / Value</option>
          <option value="omit">Omit Input (SQL NULL)</option>
          <option value="null">Explicit JSON null</option>
        </select>
      </div>

      {inputMode === 'json' ? (
        <div className="ff-field">
          <label className="ff-label" htmlFor="exec-json-input">
            Execution Input JSON
          </label>
          <textarea
            id="exec-json-input"
            className="ff-textarea ff-mono"
            value={rawJsonInput}
            disabled={submitting}
            onChange={(e) => {
              setRawJsonInput(e.target.value);
              setIdempotencyKey(createFreshIdempotencyKey());
            }}
            placeholder='{"repository": "flowforge/core", "changedFiles": 5}'
          />
        </div>
      ) : null}

      <div className="ff-field">
        <label className="ff-label" htmlFor="exec-idem-key">
          Idempotency-Key Header (Required)
        </label>
        <div style={{ display: 'flex', gap: '0.45rem' }}>
          <input
            id="exec-idem-key"
            type="text"
            className="ff-input ff-mono"
            value={idempotencyKey}
            disabled={submitting}
            onChange={(e) => setIdempotencyKey(e.target.value)}
          />
          <button
            type="button"
            className="ff-btn ff-btn-sm"
            disabled={submitting}
            onClick={() => setIdempotencyKey(createFreshIdempotencyKey())}
          >
            New Key
          </button>
        </div>
        <span className="ff-help">
          Automatically rotated when inputs change; persists one Execution + OutboxEvent.
        </span>
      </div>

      <div>
        <button type="submit" className="ff-btn ff-btn-primary" disabled={submitDisabled}>
          {submitting ? 'Submitting Request...' : 'Start Execution (HTTP 202)'}
        </button>
      </div>
    </form>
  );
}
