'use client';

import type { ReactNode } from 'react';
import {
  ApiClientError,
  extractErrorIssues,
  extractErrorMessage,
  type ApiValidationIssue,
} from '../lib/errors';

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

const STATUS_TONE_MAP: Record<string, BadgeTone> = {
  OWNER: 'accent',
  ADMIN: 'accent',
  MEMBER: 'neutral',
  DRAFT: 'neutral',
  PUBLISHED: 'success',
  PENDING: 'warning',
  PENDING_INGESTION: 'warning',
  PROCESSING: 'accent',
  READY: 'success',
  RUNNING: 'accent',
  COMPLETED: 'success',
  FAILED: 'danger',
  CANCELLED: 'neutral',
  PAUSED: 'warning',
  WAITING_FOR_APPROVAL: 'warning',
  INPUT: 'accent',
  TRANSFORM: 'warning',
  OUTPUT: 'success',
};

export function StatusBadge({
  label,
  tone,
}: {
  readonly label: string;
  readonly tone?: BadgeTone;
}) {
  const resolvedTone = tone ?? STATUS_TONE_MAP[label] ?? 'neutral';
  return (
    <span className="ff-badge" data-tone={resolvedTone}>
      {label}
    </span>
  );
}

export function ErrorAlert({
  error,
  title,
  onDismiss,
}: {
  readonly error: unknown;
  readonly title?: string;
  readonly onDismiss?: () => void;
}) {
  if (!error) {
    return null;
  }

  const message =
    typeof error === 'string' ? error : extractErrorMessage(error, 'An unexpected error occurred.');
  const errorCode = error instanceof ApiClientError ? error.code : undefined;
  const issues: readonly ApiValidationIssue[] =
    typeof error === 'string' ? [] : extractErrorIssues(error);

  return (
    <div className="ff-alert" data-tone="error" role="alert">
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '0.75rem',
        }}
      >
        <div>
          {title ? (
            <strong style={{ display: 'block', marginBottom: '0.2rem' }}>{title}</strong>
          ) : null}
          {errorCode ? (
            <code className="ff-mono" style={{ marginRight: '0.45rem', fontSize: '0.78rem' }}>
              [{errorCode}]
            </code>
          ) : null}
          <span>{message}</span>
        </div>
        {onDismiss ? (
          <button
            type="button"
            className="ff-btn ff-btn-sm"
            onClick={onDismiss}
            aria-label="Dismiss error"
          >
            Dismiss
          </button>
        ) : null}
      </div>
      {issues.length > 0 ? (
        <ul style={{ paddingLeft: '1.25rem', marginTop: '0.25rem', fontSize: '0.8rem' }}>
          {issues.map((issue, idx) => (
            <li key={`${issue.path.join('.')}-${idx}`}>
              {issue.path.length > 0 ? (
                <code className="ff-mono" style={{ marginRight: '0.4rem' }}>
                  {issue.path.join('.')}
                </code>
              ) : null}
              {issue.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function LoadingState({ message = 'Loading...' }: { readonly message?: string }) {
  return (
    <div className="ff-card" role="status" aria-live="polite">
      <p style={{ color: 'var(--ff-text-secondary)' }}>{message}</p>
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  readonly title: string;
  readonly description: string;
  readonly action?: ReactNode;
}) {
  return (
    <div className="ff-empty">
      <h2 className="ff-empty-title">{title}</h2>
      <p className="ff-empty-body">{description}</p>
      {action ? <div style={{ marginTop: '0.4rem' }}>{action}</div> : null}
    </div>
  );
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly danger?: boolean;
  readonly busy?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  if (!open) {
    return null;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="ff-confirm-title"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 60,
        background: 'rgba(2, 6, 23, 0.72)',
        display: 'grid',
        placeItems: 'center',
        padding: '1rem',
      }}
    >
      <div className="ff-card" style={{ maxWidth: '420px', width: '100%' }}>
        <h2 id="ff-confirm-title" className="ff-card-title" style={{ marginBottom: '0.5rem' }}>
          {title}
        </h2>
        <p
          style={{ color: 'var(--ff-text-secondary)', fontSize: '0.875rem', marginBottom: '1rem' }}
        >
          {description}
        </p>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
          <button type="button" className="ff-btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className={`ff-btn ${danger ? 'ff-btn-danger' : 'ff-btn-primary'}`}
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? 'Working...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
