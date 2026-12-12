import { memo, useId, useLayoutEffect, useRef, useState } from 'react';
import { Activity, Check, ChevronRight, CircleAlert, CornerDownRight, Info, Radio, Route, TerminalSquare } from 'lucide-react';
import type { FlowState } from './command-flow';
import type { OutputStream, Result, Step } from './playground-data';
import { CommandRoute } from './CommandRoute';
import './observed-command-path.css';

export type RunEntry = {
  id: number; command: string; state: FlowState; startedAt: string; steps: Step[]; reported: number;
  output: { all: string; stdout: string; stderr: string }; updates: Record<OutputStream, number>; result?: Result; note?: string;
};

function Stamp({ at }: { at: string }) {
  const date = new Date(at);
  return <time dateTime={at} title={at}>{Number.isNaN(date.getTime()) ? at :
    date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 })}</time>;
}

const statuses = { ok: 'OK', error: 'Error', info: 'Info' } as const;
const statusIcon = { ok: Check, error: CircleAlert, info: Info };
const StageRail = memo(function StageRail({ steps, demo }: { steps: Step[]; demo: boolean }) {
  const [pinned, pin] = useState<Step>();
  const rail = useRef<HTMLOListElement>(null), detailId = useId();
  // The final result serializes the steps again. Keep inspecting the same
  // source observation even when the server's retained list is shorter.
  let index = pinned ? steps.indexOf(pinned) : -1;
  if (index < 0 && pinned?.at) index = steps.findIndex(s => s.at === pinned.at && s.label === pinned.label && s.detail === pinned.detail && s.status === pinned.status);
  const following = index < 0, selected = following ? steps.length - 1 : index;
  const step = steps[selected];
  // Follow inside the rail only. New activity must not scroll the page away
  // from the editor, stdout, or an earlier stage the reader is inspecting.
  useLayoutEffect(() => {
    const list = rail.current;
    const node = list?.children[selected] as HTMLElement | undefined;
    if (!list || !node) return;
    const left = node.offsetLeft, right = left + node.offsetWidth;
    if (left < list.scrollLeft) list.scrollLeft = left;
    else if (right > list.scrollLeft + list.clientWidth) list.scrollLeft = right - list.clientWidth;
  }, [selected, step]);
  return <>
    <ol ref={rail} className="ocp-rail" aria-label="Execution stages">
      {steps.map((s, i) => {
        const Icon = statusIcon[s.status], http = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\s+(.+)$/.exec(s.label);
        const code = http && /\bHTTP [1-5]\d\d\b/.exec(s.detail)?.[0];
        return <li key={i} data-tone={s.status}>
          <button type="button" aria-controls={detailId} aria-pressed={selected === i} aria-label={`Inspect stage ${i + 1}: ${s.label}, ${statuses[s.status]}`}
            onClick={() => pin(s)}>
            <span className="ocp-node-line"><span className="ocp-pin"><Icon aria-hidden="true"/></span>
              <span>{String(i + 1).padStart(2, '0')} · {statuses[s.status]}</span></span>
            <strong>{http ? <><b>{http[1]}</b> {http[2]}</> : s.label}</strong>
            {code && <small>{code}{s.durationMs !== undefined && ` · ${s.durationMs} ms`}</small>}
          </button>
        </li>;
      })}
    </ol>
    <div className="ocp-inspect" id={detailId} role="group" aria-label="Selected stage details">
      <div className="ocp-inspect-head"><span><CornerDownRight aria-hidden="true"/>Stage {selected + 1} of {steps.length}</span>
        {following ? <span>Latest reported</span> : <button className="pg-btn" type="button" onClick={() => pin(undefined)}>Follow latest</button>}</div>
      <p>{step.detail}</p>
      <div className="ocp-meta">
        <span>{step.at ? <>{demo ? 'Fixture' : 'Source'} time: <Stamp at={step.at}/></> : 'Source time not reported'}</span>
        <span>{step.durationMs !== undefined ? `${demo ? 'Demo timing' : 'Measured'}: ${step.durationMs} ms` : 'Duration not reported'}</span>
      </div>
    </div>
  </>;
});

export function ObservedCommandPath({ entry, demo }: { entry?: RunEntry; demo: boolean }) {
  const steps = entry?.steps ?? [], running = entry?.state === 'Running';
  return <section className="ocp" aria-label="Command flow">
    <header className="ocp-head"><span className="ocp-logo"><Route aria-hidden="true"/></span>
      <div><div className="pg-kicker">Command path explorer</div><h3>{demo ? 'Simulated command path' : 'Observed command path'}</h3></div>
      <span className="pg-tag">{!entry ? 'No run' : demo && entry.result ? 'Simulated trace' :
        running ? 'Listening' : steps.length ? 'Server-reported trace' : 'Client observation'}</span>
    </header>
    {entry ? <>
      <div className="ocp-origin"><TerminalSquare aria-hidden="true"/><code>{entry.command}</code>
        <small>Submitted in browser: <Stamp at={entry.startedAt}/></small></div>
      {!demo && <CommandRoute steps={steps} running={running}/>}
      {steps.length ? <StageRail steps={steps} demo={demo}/> :
        <p className="ocp-empty">{running ? 'Waiting for the first reported stage…' : 'No execution stages reported.'}</p>}
      <div className="ocp-foot" role="status"><Radio aria-hidden="true"/>
        {`${running ? 'Waiting for more evidence' : entry.state} · ${steps.length}${entry.reported > steps.length ? ` of ${entry.reported}` : ''} reported ${entry.reported === 1 || (!entry.reported && steps.length === 1) ? 'stage' : 'stages'} shown`}</div>
    </> : <p className="ocp-empty">Run a command to follow its reported stages here.</p>}
    <small>{demo ? 'Demo fixtures do not contact a cluster.' : 'Only reported stages are shown. Cluster internals are not inferred.'}</small>
  </section>;
}

export function CommandOutput({ entry }: { entry?: RunEntry }) {
  const [channel, select] = useState<'all' | OutputStream>('all');
  const streamed = !!entry?.output.all;
  const result = entry?.result;
  const text = channel !== 'all' ? entry?.output[channel] || `No ${channel} received.` :
    entry?.output.all || result?.output || entry?.note || (entry ? result ? '(No output returned)' : 'Waiting for output…' : 'Run a command to see its output here.');
  return <div className="ocp-output">
    <div className="pg-output-title"><h3>Command output</h3><span role="status">{entry ? `${entry.state} · Run ${entry.id}` : 'Idle'}</span></div>
    {entry && <div className="ocp-channels">
      {streamed && <div role="group" aria-label="Output channels">{(['all', 'stdout', 'stderr'] as const).map(item =>
        <button type="button" key={item} aria-pressed={item === channel} onClick={() => select(item)}>
          <Activity aria-hidden="true"/>{item === 'all' ? 'Combined' : item}
          {item !== 'all' && <><span className="sr-only">{entry.output[item] ? ' received' : ' not received'}</span>
            <span className="ocp-counter" title={`${entry.updates[item]} ${item} updates`}>{entry.updates[item]}</span></>}
        </button>)}</div>}
      <span className="ocp-exit"><ChevronRight aria-hidden="true"/>{result?.exitCode !== undefined ? `Exit code: ${result.exitCode}` :
        entry.state === 'Running' ? 'Awaiting result' : 'Exit code not reported'}</span>
    </div>}
    <pre className="pg-output" aria-label="Kubernetes command output" tabIndex={0} data-error={entry?.state === 'Failed'}>{text}</pre>
    {entry?.note && streamed && <p className="pg-notice" role="status">{entry.note}</p>}
    {streamed && result?.output && result.output !== entry?.output.all && <details className="ocp-result" open={result.ok ? undefined : true}>
      <summary>Final result text</summary><pre className="pg-output">{result.output}</pre>
    </details>}
  </div>;
}
