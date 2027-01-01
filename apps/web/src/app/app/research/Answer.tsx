import { useEffect, useState, type ReactNode } from 'react';
import type { AgentCitationDto, AgentMessageDto, AgentPassageDto } from '@flowforge/contracts';
import { useAuth } from '../../../lib/auth-context';
import { Icon, Mark, Modal } from './visuals';

function Passage({
  workspaceId,
  runId,
  source,
  close,
}: {
  workspaceId: string;
  runId: string;
  source: AgentCitationDto;
  close: () => void;
}) {
  const { apiClient } = useAuth();
  const [passage, setPassage] = useState<AgentPassageDto | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void apiClient
      .getAgentPassage(workspaceId, runId, source.sourceId, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        if (
          data.chunkId !== source.chunkId ||
          data.documentId !== source.documentId ||
          data.pageNumber !== source.pageNumber ||
          data.chunkIndex !== source.chunkIndex ||
          data.documentDisplayName !== source.documentDisplayName ||
          data.contentHash !== source.contentHash ||
          data.sourceId !== source.sourceId
        ) {
          setError(true);
          return;
        }
        setPassage(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [apiClient, workspaceId, runId, source]);
  return (
    <Modal title="Cited passage" close={close}>
      <div className="rf-source-heading">
        <Icon name="file" />
        {source.documentDisplayName}
      </div>
      {error ? (
        <p role="alert">This passage is unavailable. Check your access or try again.</p>
      ) : passage ? (
        <>
          <div className="rf-muted">
            {passage.pageNumber !== null ? 'Page ' + passage.pageNumber + ' · ' : ''}Passage{' '}
            {passage.chunkIndex + 1}
          </div>
          <blockquote>{passage.content}</blockquote>
          <p className="rf-muted">
            Check this excerpt against the answer. A citation identifies a source but does not
            guarantee the claim is correct.
          </p>
        </>
      ) : (
        <p role="status">Checking passage access…</p>
      )}
    </Modal>
  );
}

// A small, allowlisted Markdown subset. Untrusted HTML, links, and images stay inert text.
// Only a reference matching this answer’s server-verified citation can become interactive.
function markdown(
  text: string,
  citations: readonly AgentCitationDto[],
  inspect: (citation: AgentCitationDto) => void,
) {
  const inline = (line: string, styled = true): ReactNode =>
    line
      .split(
        styled
          ? /(\[source-\d+\]|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\x60[^\x60\n]+\x60)/g
          : /(\[source-\d+\])/g,
      )
      .map((part, i) => {
        if (i % 2 === 0) return part;
        if (part.startsWith('**'))
          return <strong key={i}>{inline(part.slice(2, -2), false)}</strong>;
        if (part.startsWith('*')) return <em key={i}>{inline(part.slice(1, -1), false)}</em>;
        if (part.startsWith('\x60')) return <code key={i}>{part.slice(1, -1)}</code>;
        const number = part.slice(1, -1).replace('source-', '');
        const match = citations.find((c) => c.sourceId === 'source-' + number);
        return match ? (
          <button
            className="rf-reference"
            type="button"
            key={i}
            aria-label={'Citation ' + number}
            title={match.documentDisplayName}
            onClick={() => inspect(match)}
          >
            {number}
          </button>
        ) : (
          part
        );
      });
  const blocks: ReactNode[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length;) {
    const line = lines[i++]!.trim();
    if (!line) continue;
    if (/^#{1,6}\s+/.test(line)) {
      blocks.push(<h3 key={i}>{inline(line.replace(/^#{1,6}\s+/, ''))}</h3>);
    } else if (/^\*\*[^*]+\*\*$/.test(line)) {
      blocks.push(<h3 key={i}>{inline(line.slice(2, -2))}</h3>);
    } else if (/^(?:[-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\d/.test(line);
      const List = ordered ? 'ol' : 'ul';
      const marker = ordered ? /^\d+\.\s+/ : /^[-*+]\s+/;
      const items = [line];
      while (i < lines.length && marker.test(lines[i]!.trim())) items.push(lines[i++]!.trim());
      blocks.push(
        <List key={i}>
          {items.map((item, index) => (
            <li key={index}>{inline(item.replace(marker, ''))}</li>
          ))}
        </List>,
      );
    } else if (/^>\s/.test(line)) {
      blocks.push(<blockquote key={i}>{inline(line.slice(2))}</blockquote>);
    } else {
      blocks.push(<p key={i}>{inline(line)}</p>);
    }
  }
  return blocks;
}

export function Answer({
  message,
  workspaceId,
}: {
  message: AgentMessageDto;
  workspaceId: string;
}) {
  const [source, setSource] = useState<AgentCitationDto | null>(null);
  const citations = message.runId ? message.citations : [];
  return (
    <article className="rf-answer">
      <h2>
        <Mark size={22} />
        ForgeFlow
      </h2>
      <div className="rf-prose">{markdown(message.content, citations, setSource)}</div>
      {citations.length > 0 && (
        <div className="rf-citations">
          <h3>Sources</h3>
          {citations.map((c) => (
            <button type="button" key={c.sourceId} onClick={() => setSource(c)}>
              <span className="rf-reference">{c.sourceId.slice(7)}</span>
              <span>
                {c.documentDisplayName}
                {c.pageNumber !== null ? ' · p. ' + c.pageNumber : ''}
              </span>
              <Icon name="arrow" size={15} />
            </button>
          ))}
        </div>
      )}
      {source && message.runId && (
        <Passage
          workspaceId={workspaceId}
          runId={message.runId}
          source={source}
          close={() => setSource(null)}
        />
      )}
    </article>
  );
}
