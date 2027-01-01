import { useEffect, useState } from 'react';
import type { AgentRunDto, AgentStepDto } from '@flowforge/contracts';
import { isActive } from './useThread';
import { Icon } from './visuals';

function Elapsed({ run }: { run: AgentRunDto }) {
  const [now, setNow] = useState(() => Date.now());
  const active = isActive(run);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const ms = Math.max(
    0,
    (run.completedAt ? Date.parse(run.completedAt) : now) - Date.parse(run.createdAt),
  );
  return (
    <span className="rf-elapsed">
      {ms < 1000 && !active ? ms + ' ms' : Math.floor(ms / 1000) + 's'}
    </span>
  );
}

const labels = {
  PENDING: 'Research queued',
  RUNNING: 'Research in progress',
  COMPLETED: 'Research complete',
  FAILED: 'Research failed',
  OUTCOME_UNKNOWN: 'Request outcome unknown',
  CANCELLED: 'Research cancelled',
};
const stepLabels = { PLAN: 'Choose action', TOOL: 'Use tool', FINAL: 'Prepare answer' };

export function Activity({ run, steps }: { run: AgentRunDto; steps: readonly AgentStepDto[] }) {
  const active = isActive(run);
  const current = steps.at(-1);
  const failed = run.status === 'FAILED' || run.status === 'OUTCOME_UNKNOWN';
  const reason = run.stopReason?.replaceAll('_', ' ').toLowerCase();
  const insufficient = reason === 'insufficient evidence';
  return (
    <div className="rf-activity" data-error={failed}>
      <details open={active}>
        <summary>
          <Icon name={run.status === 'COMPLETED' ? 'check' : 'pulse'} size={19} />
          <span role="status">
            {active && current?.status === 'RUNNING' ? current.summary : labels[run.status]}
          </span>
          <Elapsed run={run} />
          <Icon name="down" size={16} />
        </summary>
        <ol>
          {steps.map((step) => (
            <li key={step.id}>
              <div className="rf-line">
                <span>{step.toolName || stepLabels[step.kind]}</span>
                <small>{step.status.toLowerCase()}</small>
              </div>
              <div>{step.summary}</div>
              {step.resultCount !== null && (
                <span>
                  {step.resultCount} {step.resultCount === 1 ? 'result' : 'results'}
                </span>
              )}
              {step.durationMs !== null && <small>{step.durationMs} ms</small>}
            </li>
          ))}
          {!steps.length && (
            <li>{active ? 'Waiting for the first action…' : 'No tool activity recorded.'}</li>
          )}
          {reason && <li>Stopped · {reason}</li>}
        </ol>
      </details>
      {insufficient && <p>Insufficient evidence in the selected documents.</p>}
      {run.status === 'FAILED' && (
        <p role="alert">
          Research stopped{reason ? ' (' + reason + ')' : ''}. Check your documents and question.
        </p>
      )}
      {run.status === 'OUTCOME_UNKNOWN' && (
        <p role="alert">
          The provider request could not be confirmed. It will not be retried automatically.
        </p>
      )}
      {run.status === 'CANCELLED' && run.mode === 'gemini' && (
        <p>Requests already sent to the provider may still be billed.</p>
      )}
    </div>
  );
}
