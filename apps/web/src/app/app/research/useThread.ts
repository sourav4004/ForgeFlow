import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentStepDto,
  AgentRunDto,
  ConversationDetailDto,
  CreateAgentRunRequestDto,
} from '@flowforge/contracts';
import { useAuth } from '../../../lib/auth-context';
import { ApiClientError } from '../../../lib/errors';

export function isActive(run?: AgentRunDto | null) {
  return run?.status === 'PENDING' || run?.status === 'RUNNING';
}

function submissionError(error: unknown) {
  if (error instanceof ApiClientError) {
    switch (error.statusCode) {
      case 400:
        return 'Check your question and choose up to five ready documents.';
      case 403:
      case 404:
        return 'This workspace or selection is unavailable. Check your access and refresh the library.';
      case 409:
        return 'This conversation or selection changed. Reopen the conversation before sending another question.';
      case 429:
        return 'Too many requests. Wait a moment before trying again.';
    }
  }
  return 'We couldn’t confirm submission. Retry the same question to check its status.';
}

export function useThread(
  workspaceId: string,
  id: string | null,
  onAdmitted: (id: string) => void,
) {
  const { apiClient } = useAuth();
  const [detail, setDetail] = useState<ConversationDetailDto | null>(null);
  const [steps, setSteps] = useState<readonly AgentStepDto[]>([]);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [retry, setRetry] = useState(0);
  const [pending, setPending] = useState<'sending' | 'cancelling' | null>(null);
  const [older, setOlder] = useState(false);
  const action = useRef<AbortController | null>(null);
  const history = useRef<AbortController | null>(null);
  const request = useRef<{ body: string; key: string } | null>(null);
  const run = detail?.latestRun;
  const running = isActive(run);
  const cancelling = pending === 'cancelling';

  useEffect(
    () => () => {
      action.current?.abort();
      history.current?.abort();
    },
    [],
  );

  // A keyed thread owns all its reads. A new admission or workspace change unmounts it.
  useEffect(() => {
    if (!id || cancelling) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      const data = await apiClient.getConversation(workspaceId, id, signal);
      if (signal.aborted) return;
      setDetail(data);
      setLoadError('');
      if (!data.latestRun) return;
      let current = data.latestRun;
      for (let attempt = 0; attempt < 60; attempt++) {
        if (isActive(current)) {
          const [status, timeline] = await Promise.all([
            apiClient.getAgentRun(workspaceId, current.id, signal),
            apiClient.listAgentSteps(workspaceId, current.id, signal),
          ]);
          if (signal.aborted) return;
          current = status;
          if (isActive(status)) {
            setSteps(timeline.items);
            setDetail((old) => old && { ...old, latestRun: status });
            await new Promise<void>((resolve) => {
              timer = setTimeout(resolve, attempt < 5 ? 1200 : 2200);
            });
            if (signal.aborted) return;
            continue;
          }
          // Re-read after the terminal transition so message and activity both include publication.
          const completed = await apiClient.getConversation(workspaceId, id, signal);
          if (signal.aborted) return;
          setDetail(completed);
          if (completed.latestRun && completed.latestRun.id !== current.id) {
            current = completed.latestRun;
            setSteps([]);
            continue;
          }
        }
        const terminal = await apiClient.listAgentSteps(workspaceId, current.id, signal);
        if (!signal.aborted) setSteps(terminal.items);
        return;
      }
      if (!signal.aborted) setLoadError('Automatic updates paused. Check for new activity.');
    };
    void load().catch(() => {
      if (!signal.aborted) setLoadError('Unable to refresh this conversation.');
    });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [apiClient, workspaceId, id, cancelling, retry]);

  const loadOlder = async () => {
    if (!id || !detail?.nextCursor || history.current) return;
    const controller = new AbortController();
    history.current = controller;
    setOlder(true);
    try {
      const data = await apiClient.getConversation(
        workspaceId,
        id,
        controller.signal,
        detail.nextCursor,
      );
      if (!controller.signal.aborted)
        setDetail(
          (old) =>
            old && {
              ...old,
              messages: [...data.messages, ...old.messages],
              nextCursor: data.nextCursor,
              hasMore: data.hasMore,
            },
        );
    } catch {
      if (!controller.signal.aborted)
        setActionError('Unable to load older messages. Please try again.');
    } finally {
      history.current = null;
      setOlder(false);
    }
  };

  const send = async (question: string, documentIds: string[]) => {
    if (action.current || running || !question || !documentIds.length) return;
    const controller = new AbortController();
    const input: CreateAgentRunRequestDto = {
      question,
      documentIds,
      ...(id ? { conversationId: id } : {}),
    };
    const body = JSON.stringify(input);
    if (request.current?.body !== body) request.current = { body, key: crypto.randomUUID() };
    action.current = controller;
    setPending('sending');
    setActionError('');
    try {
      const admitted = await apiClient.createAgentRun(
        workspaceId,
        request.current.key,
        input,
        controller.signal,
      );
      if (!controller.signal.aborted) onAdmitted(admitted.conversationId);
    } catch (error) {
      if (!controller.signal.aborted) {
        action.current = null;
        setPending(null);
        setActionError(submissionError(error));
      }
    }
  };

  const cancel = async () => {
    if (action.current || !run || !running) return;
    const controller = new AbortController();
    action.current = controller;
    setPending('cancelling');
    setActionError('');
    try {
      const result = await apiClient.cancelAgentRun(workspaceId, run.id, controller.signal);
      if (!controller.signal.aborted) setDetail((old) => old && { ...old, latestRun: result });
    } catch {
      if (!controller.signal.aborted)
        setActionError('Cancellation could not be confirmed. Check the latest status.');
    } finally {
      action.current = null;
      setPending(null);
    }
  };
  return {
    detail,
    steps,
    run,
    running,
    pending,
    send,
    cancel,
    loadOlder,
    older,
    actionError,
    loadError,
    refresh: () => setRetry((x) => x + 1),
  };
}

interface Page {
  items: readonly { id: string }[];
  nextCursor: string | null;
}
export function useCollection<T extends Page>(
  fetchPage: (signal: AbortSignal, cursor?: string) => Promise<T>,
) {
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const active = useRef<AbortController | null>(null);

  const load = useCallback(
    async (cursor?: string) => {
      active.current?.abort();
      const controller = new AbortController();
      active.current = controller;
      setBusy(true);
      setFailed(false);
      try {
        const next = await fetchPage(controller.signal, cursor);
        if (controller.signal.aborted) return;
        setData((old) => {
          if (!old || !cursor) return next;
          const ids = new Set(old.items.map((item) => item.id));
          return {
            ...next,
            items: [...old.items, ...next.items.filter((item) => !ids.has(item.id))],
          };
        });
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    },
    [fetchPage],
  );

  useEffect(() => {
    let mounted = true;
    void Promise.resolve().then(() => {
      if (mounted) void load();
    });
    return () => {
      mounted = false;
      active.current?.abort();
    };
  }, [load]);

  return {
    data,
    busy,
    failed,
    refresh: () => load(),
    more: () => load(data?.nextCursor ?? undefined),
  };
}
