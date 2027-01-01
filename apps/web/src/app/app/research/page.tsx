'use client';

import Link from 'next/link';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type { AuthUserDto, WorkspaceDto } from '@flowforge/contracts';
import { Activity } from './Activity';
import { Answer } from './Answer';
import { Composer } from './Composer';
import { Icon, Mark, Modal } from './visuals';
import { useCollection, useThread } from './useThread';
import './research.css';
import { useWorkspace } from '../../../lib/workspace-context';
import { WorkspaceCreatorForm } from '../../../components/WorkspaceCreatorForm';
import { useAuth } from '../../../lib/auth-context';
import { ErrorAlert, LoadingState } from '../../../components/ui';

export default function ResearchPage() {
  const { activeWorkspace, loading, error } = useWorkspace();
  const { user } = useAuth();
  if (loading || !user) return <LoadingState message="Loading your workspace…" />;
  if (error) return <ErrorAlert error={error} title="Unable to load your workspace" />;
  if (!activeWorkspace)
    return (
      <main className="ff-auth-page">
        <div className="ff-auth-card">
          <h1 className="ff-page-title">Create your research workspace</h1>
          <p>Give your papers and conversations a home.</p>
          <WorkspaceCreatorForm />
        </div>
      </main>
    );
  return (
    <ResearchWorkspace
      key={user.id + ':' + activeWorkspace.id}
      workspace={activeWorkspace}
      user={user}
    />
  );
}

function readThread(key: string) {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function ResearchWorkspace({ workspace, user }: { workspace: WorkspaceDto; user: AuthUserDto }) {
  const { apiClient, signOut } = useAuth();
  const { workspaces, selectWorkspace, canMutate } = useWorkspace();
  const [mobile, setMobile] = useState(false);
  const storageKey = 'forgeflow.thread.v1:' + user.id + ':' + workspace.id;
  const [view, setView] = useState(() => ({ id: readThread(storageKey), revision: 0 }));
  const fetchPage = useCallback(
    (signal: AbortSignal, cursor?: string) =>
      apiClient.listConversations(workspace.id, signal, cursor),
    [apiClient, workspace.id],
  );
  const history = useCollection(fetchPage);
  const open = (id: string | null) => {
    try {
      if (id) sessionStorage.setItem(storageKey, id);
      else sessionStorage.removeItem(storageKey);
    } catch {
      /* History still works with restricted storage. */
    }
    setView((old) => ({ id, revision: old.revision + 1 }));
    setMobile(false);
  };
  const menu = (
    <div className="rf-menu">
      <div className="rf-brand">
        <Mark />
        ForgeFlow
      </div>
      <div className="rf-workspace">
        <Icon name="layers" size={19} />
        <select
          aria-label="Active workspace"
          value={workspace.id}
          onChange={(event) => selectWorkspace(event.target.value)}
        >
          {workspaces.map((ws) => (
            <option key={ws.id} value={ws.id}>
              {ws.name}
            </option>
          ))}
        </select>
        <Icon name="select" size={16} />
      </div>
      <button className="rf-primary" onClick={() => open(null)}>
        <Icon name="pen" />
        New conversation
      </button>
      <Link href="/app/documents" className="rf-link">
        <Icon name="library" />
        Document library
      </Link>
      <nav aria-label="Conversation history">
        <h2>Recent conversations</h2>
        {history.data?.items.map((item) => (
          <button
            className="rf-link"
            key={item.id}
            aria-current={view.id === item.id ? 'page' : undefined}
            title={item.title}
            onClick={() => open(item.id)}
          >
            <Icon name="chat" size={16} />
            <span>{item.title}</span>
          </button>
        ))}
        {history.failed ? (
          <p role="alert">
            Unable to load history.{' '}
            <button className="rf-text" onClick={() => void history.refresh()}>
              Retry
            </button>
          </p>
        ) : history.busy ? (
          <p>Loading history…</p>
        ) : !history.data?.items.length ? (
          <p>Your conversations will appear here.</p>
        ) : null}
        {history.data?.nextCursor && (
          <button className="rf-text" disabled={history.busy} onClick={() => void history.more()}>
            Load more conversations
          </button>
        )}
      </nav>
      <Link href="/app" className="rf-link">
        <Icon name="console" />
        Workspace console
      </Link>
      <div className="rf-account">
        <span>{(user.name || user.email).slice(0, 1).toUpperCase()}</span>
        <div>
          <span>{user.name || 'My account'}</span>
          <small>{user.email}</small>
        </div>
        <button
          className="rf-icon"
          aria-label="Sign out"
          title="Sign out"
          onClick={() => void signOut()}
        >
          <Icon name="signout" />
        </button>
      </div>
    </div>
  );
  return (
    <div className="rf">
      <aside>{menu}</aside>
      {mobile && (
        <Modal title="Navigation" close={() => setMobile(false)}>
          {menu}
        </Modal>
      )}
      <main>
        <header>
          <button
            className="rf-icon rf-mobile"
            aria-label="Open sidebar"
            onClick={() => setMobile(true)}
          >
            <Icon name="menu" size={21} />
          </button>
          <span>Research assistant</span>
          {history.data?.mode === 'demo' && (
            <span className="rf-demo" title="Deterministic demo provider. No live AI requests.">
              Demo mode
            </span>
          )}
          {canMutate && (
            <Link href="/app/documents" aria-label="Upload document">
              <Icon name="upload" size={17} />
              <span>Upload document</span>
            </Link>
          )}
        </header>
        <Conversation
          key={view.revision}
          workspaceId={workspace.id}
          id={view.id}
          admitted={(id) => {
            open(id);
            void history.refresh();
          }}
        />
      </main>
    </div>
  );
}

function Conversation({
  workspaceId,
  id,
  admitted,
}: {
  workspaceId: string;
  id: string | null;
  admitted: (id: string) => void;
}) {
  const thread = useThread(workspaceId, id, admitted);
  const { detail, loadError, refresh, run, steps, older, loadOlder } = thread;
  const bottom = useRef<HTMLDivElement>(null);
  const last = detail?.messages.at(-1);
  useEffect(() => {
    if (last?.id) bottom.current?.scrollIntoView?.({ block: 'start' });
  }, [last?.id]);
  const error = loadError ? (
    <div role="alert" className="rf-notice">
      {loadError}{' '}
      <button className="rf-text" onClick={refresh}>
        Refresh
      </button>
    </div>
  ) : null;
  if (id && !detail)
    return (
      error ?? (
        <p className="rf-notice" role="status">
          Opening conversation…
        </p>
      )
    );
  const welcome = !last && !run;
  return (
    <>
      {error}
      {!welcome && (
        <div className="rf-log">
          <div className="rf-measure">
            {detail?.nextCursor && !thread.running && (
              <button className="rf-text" onClick={() => void loadOlder()} disabled={older}>
                {older ? 'Loading…' : 'Load earlier messages'}
              </button>
            )}
            {detail?.messages.map((message) => (
              <Fragment key={message.id}>
                {message === last && <div ref={bottom} className="rf-anchor" />}
                {message === last && message.role === 'ASSISTANT' && run && (
                  <Activity run={run} steps={steps} />
                )}
                {message.role === 'USER' ? (
                  <p className="rf-question">{message.content}</p>
                ) : (
                  <Answer message={message} workspaceId={workspaceId} />
                )}
              </Fragment>
            ))}
            {run && last?.role !== 'ASSISTANT' && <Activity run={run} steps={steps} />}
          </div>
        </div>
      )}
      <Composer thread={thread} workspaceId={workspaceId} welcome={welcome} />
    </>
  );
}
