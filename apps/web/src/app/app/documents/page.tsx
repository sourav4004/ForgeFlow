'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  DEFAULT_MAX_DOCUMENT_BYTES,
  type DocumentStatusDto,
  type DocumentSummaryDto,
  type WorkspaceDto,
} from '@flowforge/contracts';
import { EmptyState, ErrorAlert, LoadingState, StatusBadge } from '../../../components/ui';
import { useAuth } from '../../../lib/auth-context';
import { formatDateTime } from '../../../lib/formatters';
import { useWorkspace } from '../../../lib/workspace-context';

const TERMINAL_DOCUMENT_STATUSES: ReadonlySet<DocumentStatusDto> = new Set(['READY', 'FAILED']);
const POLL_DELAYS_MS = [1_500, 2_000, 3_000, 5_000] as const;
const MAX_AUTO_POLL_ATTEMPTS = 60;
const ACCEPTED_EXTENSIONS = ['.pdf', '.txt', '.md'] as const;
const SERVER_MAX_DOCUMENT_BYTES_CEILING = 52_428_800;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function statusTone(status: DocumentStatusDto): 'success' | 'warning' | 'danger' | 'accent' {
  if (status === 'READY') return 'success';
  if (status === 'FAILED') return 'danger';
  if (status === 'PROCESSING') return 'accent';
  return 'warning';
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const err = error as { readonly name?: unknown; readonly code?: unknown };
  return err.name === 'AbortError' || err.code === 'ABORT_ERR';
}

/**
 * Keyed per workspace ID so switching workspaces immediately unmounts/aborts the previous
 * workspace's view, requests, timers, form inputs, errors, and document list with zero leakage.
 */
function WorkspaceDocumentsView({
  workspace,
  canMutate,
}: {
  readonly workspace: WorkspaceDto;
  readonly canMutate: boolean;
}) {
  const { apiClient } = useAuth();
  const workspaceId = workspace.id;

  const [documents, setDocuments] = useState<readonly DocumentSummaryDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<unknown>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pollAttemptRef = useRef(0);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const activeManualControllerRef = useRef<AbortController | null>(null);
  const activePollControllerRef = useRef<AbortController | null>(null);
  const uploadingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeManualControllerRef.current?.abort();
      activeManualControllerRef.current = null;
      activePollControllerRef.current?.abort();
      activePollControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    activeManualControllerRef.current?.abort();
    activePollControllerRef.current?.abort();
    activePollControllerRef.current = null;

    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    const controller = new AbortController();
    activeManualControllerRef.current = controller;

    void Promise.resolve()
      .then(() => {
        if (!mountedRef.current || controller.signal.aborted || requestSeqRef.current !== seq) {
          return null;
        }
        setLoading(true);
        setListError(null);
        return apiClient.listDocuments(workspaceId, { limit: 50 }, { signal: controller.signal });
      })
      .then((res) => {
        if (
          !res ||
          !mountedRef.current ||
          controller.signal.aborted ||
          requestSeqRef.current !== seq
        ) {
          return;
        }
        setDocuments(res.items);
      })
      .catch((err) => {
        if (
          isAbortError(err) ||
          !mountedRef.current ||
          controller.signal.aborted ||
          requestSeqRef.current !== seq
        ) {
          return;
        }
        setListError(err);
      })
      .finally(() => {
        if (activeManualControllerRef.current === controller) {
          activeManualControllerRef.current = null;
          if (mountedRef.current) {
            setLoading(false);
          }
        }
      });

    return () => {
      controller.abort();
      if (activeManualControllerRef.current === controller) {
        activeManualControllerRef.current = null;
      }
    };
  }, [apiClient, workspaceId, refreshTick]);

  const hasNonTerminal = documents.some((doc) => !TERMINAL_DOCUMENT_STATUSES.has(doc.status));

  useEffect(() => {
    if (!hasNonTerminal) {
      pollAttemptRef.current = 0;
      return;
    }

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let pollController: AbortController | null = null;

    const scheduleNext = () => {
      if (cancelled || pollAttemptRef.current >= MAX_AUTO_POLL_ATTEMPTS) {
        return;
      }
      const delay =
        POLL_DELAYS_MS[Math.min(pollAttemptRef.current, POLL_DELAYS_MS.length - 1)] ?? 3_000;

      timerId = setTimeout(() => {
        timerId = null;
        if (cancelled || !mountedRef.current) {
          return;
        }
        // Never overlap a background poll with an in-flight manual/initial list GET or upload.
        if (
          activePollControllerRef.current !== null ||
          activeManualControllerRef.current !== null ||
          uploadingRef.current
        ) {
          scheduleNext();
          return;
        }
        const seq = requestSeqRef.current + 1;
        requestSeqRef.current = seq;
        const controller = new AbortController();
        pollController = controller;
        activePollControllerRef.current = controller;
        pollAttemptRef.current += 1;

        void apiClient
          .listDocuments(workspaceId, { limit: 50 }, { signal: controller.signal })
          .then((res) => {
            if (
              cancelled ||
              !mountedRef.current ||
              controller.signal.aborted ||
              requestSeqRef.current !== seq
            ) {
              return;
            }
            setDocuments(res.items);
          })
          .catch(() => {
            // Keep existing persisted rows on transient GET failure; never re-upload.
          })
          .finally(() => {
            if (activePollControllerRef.current === controller) {
              activePollControllerRef.current = null;
            }
            if (!cancelled && mountedRef.current) {
              scheduleNext();
            }
          });
      }, delay);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (pollController) {
        pollController.abort();
        if (activePollControllerRef.current === pollController) {
          activePollControllerRef.current = null;
        }
      }
    };
  }, [apiClient, workspaceId, hasNonTerminal]);

  const handleUpload = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canMutate) return;

    setUploadError(null);
    setUploadNotice(null);

    if (!selectedFile) {
      setUploadError('Choose a PDF, TXT, or Markdown file to upload.');
      return;
    }

    const lowerName = selectedFile.name.toLowerCase();
    if (!ACCEPTED_EXTENSIONS.some((ext) => lowerName.endsWith(ext))) {
      setUploadError('Only .pdf, .txt, and .md files are supported.');
      return;
    }
    if (selectedFile.size <= 0) {
      setUploadError('Selected file is empty.');
      return;
    }
    if (selectedFile.size > SERVER_MAX_DOCUMENT_BYTES_CEILING) {
      setUploadError(
        `File exceeds maximum server-configurable limit (${formatBytes(SERVER_MAX_DOCUMENT_BYTES_CEILING)}).`,
      );
      return;
    }

    uploadingRef.current = true;
    setUploading(true);
    try {
      const response = await apiClient.uploadDocument(
        workspaceId,
        selectedFile,
        displayName.trim() || undefined,
      );
      if (!mountedRef.current) {
        return;
      }
      // Invalidate and abort any obsolete earlier list/poll GET so it cannot overwrite the
      // newly accepted HTTP 202 document within the same workspace.
      requestSeqRef.current += 1;
      activeManualControllerRef.current?.abort();
      activeManualControllerRef.current = null;
      activePollControllerRef.current?.abort();
      activePollControllerRef.current = null;
      setLoading(false);
      setListError(null);
      setDocuments((prev) => [
        response.document,
        ...prev.filter((d) => d.id !== response.document.id),
      ]);
      setUploadNotice(
        `Accepted "${response.document.displayName}" (${response.document.status}). Worker ingestion has been queued.`,
      );
      setSelectedFile(null);
      setDisplayName('');
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      pollAttemptRef.current = 0;
    } catch (err) {
      if (!mountedRef.current) {
        return;
      }
      setUploadError(err instanceof Error ? err.message : 'Document upload failed.');
    } finally {
      uploadingRef.current = false;
      if (mountedRef.current) {
        setUploading(false);
      }
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <div className="ff-page-header">
        <div>
          <h1 className="ff-page-title">Documents</h1>
          <p className="ff-page-subtitle">
            Workspace <strong style={{ color: 'var(--ff-text)' }}>{workspace.name}</strong> &bull;{' '}
            <StatusBadge label={workspace.role} /> &bull; Ask questions once your documents are
            ready.
          </p>
        </div>

        <Link href="/app/research" className="ff-btn ff-btn-primary">
          Open research assistant
        </Link>
        <button
          type="button"
          className="ff-btn ff-btn-sm"
          onClick={() => setRefreshTick((n) => n + 1)}
          disabled={loading}
        >
          {loading ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

      {canMutate ? (
        <section className="ff-card">
          <h2 className="ff-card-title" style={{ marginBottom: '0.75rem' }}>
            Upload Document
          </h2>
          <form
            onSubmit={(e) => {
              void handleUpload(e);
            }}
            style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}
            noValidate
          >
            {uploadError ? (
              <div className="ff-alert" data-tone="error" role="alert">
                <span>{uploadError}</span>
              </div>
            ) : null}
            {uploadNotice ? (
              <div className="ff-alert" data-tone="info" role="status">
                <span>{uploadNotice}</span>
              </div>
            ) : null}

            <div className="ff-grid-two" style={{ gap: '0.85rem' }}>
              <div className="ff-field">
                <label className="ff-label" htmlFor="doc-upload-file">
                  Document File (.pdf, .txt, .md — server limit, default{' '}
                  {formatBytes(DEFAULT_MAX_DOCUMENT_BYTES)})
                </label>
                <input
                  ref={fileInputRef}
                  id="doc-upload-file"
                  type="file"
                  accept=".pdf,.txt,.md,application/pdf,text/plain,text/markdown"
                  className="ff-input"
                  disabled={uploading}
                  onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                />
              </div>

              <div className="ff-field">
                <label className="ff-label" htmlFor="doc-display-name">
                  Display Name (optional)
                </label>
                <input
                  id="doc-display-name"
                  type="text"
                  className="ff-input"
                  placeholder="Architecture Handbook"
                  value={displayName}
                  disabled={uploading}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </div>
            </div>

            <div>
              <button type="submit" className="ff-btn ff-btn-primary" disabled={uploading}>
                {uploading ? 'Uploading...' : 'Upload & Queue Ingestion'}
              </button>
            </div>
          </form>
        </section>
      ) : (
        <div className="ff-alert" data-tone="info">
          <span>
            Your workspace role is <strong>MEMBER</strong> (read-only). Only OWNER or ADMIN members
            can upload documents.
          </span>
        </div>
      )}

      <ErrorAlert error={listError} title="Failed to load documents" />

      <section className="ff-card">
        <div className="ff-card-header">
          <h2 className="ff-card-title">Workspace Document Library</h2>
          <span className="ff-badge">{documents.length}</span>
        </div>

        {loading && documents.length === 0 ? (
          <LoadingState message="Loading workspace documents..." />
        ) : documents.length === 0 ? (
          <EmptyState
            title="No documents uploaded yet"
            description="Upload a text-based PDF, TXT, or Markdown file to extract, chunk, and index embeddings in pgvector."
          />
        ) : (
          <div className="ff-table-wrap">
            <table className="ff-table">
              <thead>
                <tr>
                  <th>Document</th>
                  <th>Type / Size</th>
                  <th>Status</th>
                  <th>Pages</th>
                  <th>Chunks</th>
                  <th>Uploaded</th>
                  <th>Completed</th>
                </tr>
              </thead>
              <tbody>
                {documents.map((doc) => (
                  <tr key={doc.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{doc.displayName}</div>
                      <div
                        className="ff-mono"
                        style={{ fontSize: '0.74rem', color: 'var(--ff-text-muted)' }}
                      >
                        {doc.originalFilename}
                      </div>
                      {doc.status === 'FAILED' && doc.failureMessage ? (
                        <div
                          style={{
                            fontSize: '0.76rem',
                            color: 'var(--ff-danger)',
                            marginTop: '0.2rem',
                          }}
                        >
                          {doc.failureCode ? `[${doc.failureCode}] ` : ''}
                          {doc.failureMessage}
                        </div>
                      ) : null}
                    </td>
                    <td style={{ fontSize: '0.78rem' }}>
                      <div className="ff-mono">{doc.mimeType}</div>
                      <div style={{ color: 'var(--ff-text-muted)' }}>
                        {formatBytes(doc.fileSizeBytes)}
                      </div>
                    </td>
                    <td>
                      <StatusBadge label={doc.status} tone={statusTone(doc.status)} />
                    </td>
                    <td className="ff-mono">{doc.pageCount ?? '—'}</td>
                    <td className="ff-mono">{doc.chunkCount}</td>
                    <td style={{ fontSize: '0.78rem', color: 'var(--ff-text-secondary)' }}>
                      {formatDateTime(doc.createdAt)}
                    </td>
                    <td style={{ fontSize: '0.78rem', color: 'var(--ff-text-secondary)' }}>
                      {formatDateTime(doc.completedAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

export default function DocumentsPage() {
  const { activeWorkspace, canMutate, loading: workspacesLoading } = useWorkspace();

  if (workspacesLoading) {
    return <LoadingState message="Loading active workspace..." />;
  }

  if (!activeWorkspace) {
    return (
      <EmptyState
        title="Select a workspace first"
        description="Documents are isolated strictly per workspace."
      />
    );
  }

  return (
    <WorkspaceDocumentsView
      key={activeWorkspace.id}
      workspace={activeWorkspace}
      canMutate={canMutate}
    />
  );
}
