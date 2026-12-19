'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState, type FormEvent } from 'react';
import {
  CreateExecutionRequestSchema,
  ExecutionIdempotencyKeySchema,
  type WorkflowVersionSummaryDto,
} from '@flowforge/contracts';
import { useAuth } from '../lib/auth-context';
import { ApiClientError } from '../lib/errors';
import { formatDateTime } from '../lib/formatters';
import { ErrorAlert } from './ui';

function createFreshIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `ui-${crypto.randomUUID()}`;
  }
  return `ui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

type InputMode = 'json' | 'omit' | 'null';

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
    readonly outboxEventId: string;
    readonly idempotencyStatus: string;
  } | null>(null);

  const effectiveVersionId = sortedVersions.some((v) => v.id === selectedVersionId)
    ? selectedVersionId
    : defaultVersionId && sortedVersions.some((v) => v.id === defaultVersionId)
      ? defaultVersionId
      : (sortedVersions[0]?.id ?? '');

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

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setAcceptedResult(null);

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
            executionId: {acceptedResult.executionId} &bull; status: PENDING &bull;{' '}
            {acceptedResult.idempotencyStatus}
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
            setIdempotencyKey(createFreshIdempotencyKey());
          }}
        >
          {sortedVersions.map((ver) => (
            <option key={ver.id} value={ver.id}>
              v{ver.versionNumber} ({formatDateTime(ver.createdAt)})
            </option>
          ))}
        </select>
      </div>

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
          Automatically rotated when inputs change; persists one PENDING Execution + OutboxEvent.
        </span>
      </div>

      <div>
        <button type="submit" className="ff-btn ff-btn-primary" disabled={submitting}>
          {submitting ? 'Submitting Request...' : 'Start Execution (HTTP 202)'}
        </button>
      </div>
    </form>
  );
}
