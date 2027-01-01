import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DocumentSummaryDto } from '@flowforge/contracts';
import { useAuth } from '../../../lib/auth-context';
import { useWorkspace } from '../../../lib/workspace-context';
import { useCollection, type useThread } from './useThread';
import { Bookplate, Icon, Modal } from './visuals';

const prompts = [
  {
    title: 'Compare papers',
    icon: 'compare',
    text: 'Compare these two research papers, identify their methodological differences, explain where they disagree and cite relevant passages.',
  },
  {
    title: 'Summarize findings',
    icon: 'file',
    text: 'What are the key findings and limitations of each study? Cite the relevant passages.',
  },
  {
    title: 'Find evidence',
    icon: 'search',
    text: 'Which passages provide the strongest evidence for the main conclusion?',
  },
] as const;
const statusLabel = {
  PENDING_INGESTION: 'Queued',
  PROCESSING: 'Processing',
  FAILED: 'Failed',
  READY: 'Ready',
};
type Thread = ReturnType<typeof useThread>;

function useDocuments(workspaceId: string, selection: readonly string[]) {
  const { apiClient } = useAuth();
  const fetchPage = useCallback(
    async (signal: AbortSignal, cursor?: string) => {
      const data = await apiClient.listDocuments(
        workspaceId,
        { limit: 50, ...(cursor ? { cursor } : {}) },
        { signal },
      );
      const items = data.items.filter((item) => item.workspaceId === workspaceId);
      // A restored selection can contain documents outside the newest page.
      const missing = cursor ? [] : selection.filter((id) => !items.some((doc) => doc.id === id));
      const restored = await Promise.allSettled(
        missing.map((id) => apiClient.getDocument(workspaceId, id)),
      );
      for (const result of restored) {
        if (result.status === 'fulfilled' && result.value.workspaceId === workspaceId)
          items.push(result.value);
      }
      return { ...data, items };
    },
    [apiClient, workspaceId, selection],
  );
  return useCollection(fetchPage);
}

function DocumentPicker({
  library,
  ids,
  change,
  close,
}: {
  library: ReturnType<typeof useDocuments>;
  ids: readonly string[];
  change: (ids: string[]) => void;
  close: () => void;
}) {
  const { data, busy, failed, refresh, more } = library;
  const [selected, setSelected] = useState(ids);
  const [filter, setFilter] = useState('');
  const matches = data?.items.filter((item) =>
    item.displayName.toLowerCase().includes(filter.toLowerCase().trim()),
  );
  return (
    <Modal title="Select documents" close={close}>
      <p className="rf-muted">Choose up to five ready documents for this question.</p>
      <div className="rf-line">
        <input
          type="search"
          aria-label="Filter loaded documents"
          placeholder="Filter loaded documents…"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <button
          className="rf-icon"
          type="button"
          aria-label="Refresh documents"
          title="Refresh documents"
          disabled={busy}
          onClick={() => void refresh()}
        >
          <Icon name="refresh" />
        </button>
      </div>
      <div className="rf-choices">
        {failed && <p role="alert">Couldn’t load the library. Refresh to try again.</p>}
        {matches?.map((item) => {
          const checked = selected.includes(item.id);
          return (
            <label key={item.id} data-status={item.status}>
              <input
                type="checkbox"
                checked={checked}
                disabled={item.status !== 'READY' || (!checked && selected.length >= 5)}
                onChange={() =>
                  setSelected(
                    checked ? selected.filter((id) => id !== item.id) : [...selected, item.id],
                  )
                }
              />
              <span>{item.displayName}</span>
              <small>{statusLabel[item.status]}</small>
            </label>
          );
        })}
        {busy ? (
          <p role="status">Loading documents…</p>
        ) : !matches?.length && !failed ? (
          <p>{filter ? 'No matches in these documents.' : 'Your document library is empty.'}</p>
        ) : null}
        {data?.nextCursor && (
          <button className="rf-text" disabled={busy} onClick={() => void more()}>
            Load more documents
          </button>
        )}
      </div>
      <div className="rf-line">
        <Link className="rf-text" href="/app/documents">
          <Icon name="upload" />
          Upload document
        </Link>
        <button
          className="rf-primary"
          disabled={busy}
          onClick={() => {
            change(
              selected.filter((id) => data?.items.some((d) => d.id === id && d.status === 'READY')),
            );
            close();
          }}
        >
          Done
        </button>
      </div>
    </Modal>
  );
}

const empty: readonly string[] = [];
function readyDocuments(docs: readonly DocumentSummaryDto[], ids: readonly string[]) {
  return ids.flatMap((id) => docs.filter((item) => item.id === id && item.status === 'READY'));
}

export function Composer({
  thread,
  workspaceId,
  welcome,
}: {
  thread: Thread;
  workspaceId: string;
  welcome: boolean;
}) {
  const { canMutate } = useWorkspace();
  const [draft, setDraft] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const [picker, setPicker] = useState(false);
  const { run, running, pending, send, cancel, actionError } = thread;
  const [initial] = useState(run?.documentIds ?? empty);
  const [ids, setIds] = useState(initial);
  const library = useDocuments(workspaceId, initial);
  const selected = readyDocuments(library.data?.items ?? [], ids);
  const valid =
    canMutate &&
    draft.trim().length > 0 &&
    selected.length > 0 &&
    selected.length === ids.length &&
    !running &&
    !pending;
  useEffect(() => {
    const field = input.current;
    if (field) {
      field.style.height = 'auto';
      field.style.height = field.scrollHeight + 'px';
    }
  }, [draft]);

  return (
    <div className={welcome ? 'rf-welcome' : 'rf-dock'}>
      <div className="rf-measure">
        {welcome && (
          <div className="rf-intro">
            <Bookplate />
            <h1>What are you researching?</h1>
            <p>Select documents, ask a question and explore the evidence.</p>
          </div>
        )}
        {actionError && <p role="alert">{actionError}</p>}
        {!canMutate ? (
          <p className="rf-notice">
            Read-only access. Ask a workspace owner or admin to start research.
          </p>
        ) : (
          <>
            {library.failed && !picker && (
              <p role="alert">
                Couldn’t load all documents.{' '}
                <button className="rf-text" onClick={() => void library.refresh()}>
                  Retry
                </button>
              </p>
            )}
            {!library.busy && ids.length > selected.length && (
              <p role="alert">Some documents are unavailable. Review your selection.</p>
            )}
            <form
              className="rf-composer"
              onSubmit={(event) => {
                event.preventDefault();
                if (valid)
                  void send(
                    draft.trim(),
                    selected.map((item) => item.id),
                  );
              }}
            >
              {selected.length > 0 && (
                <div className="rf-chips">
                  {selected.map((item) => (
                    <button
                      type="button"
                      key={item.id}
                      title={item.displayName}
                      aria-label={'Remove ' + item.displayName}
                      disabled={!!pending || running}
                      onClick={() => setIds(ids.filter((id) => id !== item.id))}
                    >
                      <Icon name="file" size={15} />
                      <span>{item.displayName}</span>
                      <Icon name="close" size={14} />
                    </button>
                  ))}
                </div>
              )}
              <textarea
                ref={input}
                aria-label="Research question"
                placeholder={welcome ? 'Ask about your documents…' : 'Ask a follow-up question…'}
                rows={welcome ? 2 : 1}
                maxLength={2000}
                value={draft}
                disabled={pending === 'sending'}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    if (valid) event.currentTarget.form?.requestSubmit();
                  }
                }}
              />
              <div className="rf-line">
                <button
                  type="button"
                  className="rf-select"
                  disabled={running || !!pending}
                  onClick={() => setPicker(true)}
                  aria-label="Select documents"
                  aria-haspopup="dialog"
                >
                  <Icon name="papers" />
                  {selected.length ? selected.length + ' selected' : 'Select documents'}
                  <Icon name="down" size={15} />
                </button>
                {draft.length >= 1800 && <small>{draft.length}/2000</small>}
                {!running && (
                  <button
                    type="submit"
                    aria-label="Send question"
                    className="rf-send"
                    disabled={!valid}
                    title={!selected.length ? 'Select at least one document' : 'Send question'}
                  >
                    <Icon name="send" size={22} />
                  </button>
                )}
              </div>
            </form>
            {welcome && (
              <div className="rf-prompts">
                {prompts.map((item) => (
                  <button
                    key={item.title}
                    disabled={!!pending}
                    onClick={() => {
                      setDraft(item.text);
                      input.current?.focus();
                    }}
                  >
                    <Icon name={item.icon} />
                    {item.title}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
        {running && (
          <button className="rf-stop" disabled={!!pending} onClick={() => void cancel()}>
            <Icon name="stop" size={16} />
            {pending === 'cancelling' ? 'Cancelling…' : 'Cancel research'}
          </button>
        )}
        {pending === 'sending' && <p role="status">Submitting question…</p>}
        {picker && (
          <DocumentPicker
            library={library}
            ids={selected.map((item) => item.id)}
            change={setIds}
            close={() => setPicker(false)}
          />
        )}
      </div>
    </div>
  );
}
