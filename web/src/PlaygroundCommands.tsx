import { Fragment, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { BookOpen, ChevronDown, CornerDownLeft, Pencil, Play, Square, TerminalSquare } from 'lucide-react';
import { DEMO } from './model';
import { limitOutput, MAX_STEPS, runCommand, type ProgressFrame, type Result } from './playground-data';
import { CommandOutput, ObservedCommandPath, type RunEntry } from './ObservedCommandPath';
import { KubernetesReadPath } from './KubernetesReadPath';
import { namedPodRead, workloadCommand } from './command-observations';

const HISTORY_LIMIT = 12;
const readExamples = ['kubectl get pods', 'kubectl get svc'];
const editExamples = ['kubectl run nginx-pod --image=nginx', 'kubectl apply -f -'];
type Props = { context: string; namespace: string; renderAfterRun?: (command: string, result: Result) => ReactNode; renderLiveRun?: (entry:RunEntry)=>ReactNode };

function appendFrame(entry: RunEntry, frame: ProgressFrame): RunEntry {
  if (frame.type === 'step') {
    // Keep the validation/dispatch/start evidence as well as recent HTTP
    // calls, so discovery churn doesn't turn a known start back into unknown.
    const retained = entry.steps.length < MAX_STEPS ? entry.steps : [...entry.steps.slice(0, 3), ...entry.steps.slice(4)];
    return { ...entry, reported: entry.reported + 1, steps: [...retained, frame.step] };
  }
  return { ...entry, updates: { ...entry.updates, [frame.stream]: entry.updates[frame.stream] + 1 }, output: { ...entry.output,
    all: limitOutput(entry.output.all + frame.text), [frame.stream]: limitOutput(entry.output[frame.stream] + frame.text) } };
}

function ScopedCommands({ context, namespace, renderAfterRun, renderLiveRun }: Props) {
  const [command, setCommand] = useState(''), [history, setHistory] = useState<RunEntry[]>([]), [selected, select] = useState(0);
  const [stdin, setStdin] = useState(''), [stdinEnabled, enableStdin] = useState(false);
  const [showGuide, setShowGuide] = useState(context === DEMO);
  const editor = useRef<HTMLInputElement>(null), guideId = useId();
  const active = useRef<AbortController | null>(null), sequence = useRef(0);
  useLayoutEffect(() => () => { active.current?.abort(); active.current = null; }, []);
  const entry = history.find(h => h.id === selected);
  const canFollow=(cmd:string)=>!!renderLiveRun && (context===DEMO ? workloadCommand(cmd)==='run' : !!workloadCommand(cmd)||!!namedPodRead(cmd));
  const liveView=entry && canFollow(entry.command) ? renderLiveRun?.(entry) : undefined;
  const busy = history[0]?.state === 'Running', demo = context === DEMO || !!entry?.result?.simulated;
  const wantsStdin = /(?:^|\s)(?:-f|--filename)(?:\s+|=)-(?=\s|$)/.test(command);
  const update = (id: number, transform: (h: RunEntry) => RunEntry) => setHistory(list => list.map(h => h.id === id ? transform(h) : h));
  async function run(value: string, input?: string) {
    const cmd = value.trim();
    if (!cmd || active.current) return;
    const controller = new AbortController(), id = ++sequence.current;
    active.current = controller;
    const next: RunEntry = { id, command: cmd, state: 'Running', startedAt: new Date().toISOString(),
      steps: [], reported: 0, output: { all: '', stdout: '', stderr: '' }, updates: { stdout: 0, stderr: 0 } };
    setHistory(list => [next, ...list].slice(0, HISTORY_LIMIT));
    select(id);
    setShowGuide(canFollow(cmd) || context===DEMO);
    try {
      const result = await runCommand(context, namespace, cmd, controller.signal, { stdin: input, onFrame: frame => {
        if (!controller.signal.aborted) update(id, h => appendFrame(h, frame));
      } });
      if (!controller.signal.aborted) update(id, h => ({ ...h, state: result.ok ? 'Completed' : 'Failed', result,
        steps: result.steps.length ? result.steps : h.steps }));
    } catch (error) {
      if (!controller.signal.aborted) update(id, h => ({ ...h, state: 'Failed', note: error instanceof Error ? error.message : 'Command request failed.' }));
    } finally { if (active.current === controller) active.current = null; }
  }
  const cancel = () => {
    if (!active.current) return;
    active.current.abort(); active.current = null;
    update(sequence.current, h => ({ ...h, state: 'Canceled', note: 'Stopped waiting for this request. Server completion is unknown.' }));
  };
  return <section className="pg-card" aria-label="Kubernetes commands">
    <header className="pg-head"><span className="pg-icon"><TerminalSquare/></span><div><div className="pg-kicker">Cluster API</div><h2>Kubernetes commands</h2></div>
      {context === DEMO && <span className="pg-tag">Simulated</span>}</header>
    <p>{namespace ? <>Namespace: <strong>{namespace}</strong>. </> : 'No namespace selected. '}
      {context === DEMO ? 'Try kubectl commands against offline fixtures. No cluster is contacted.' :
        'Run a kubectl command in the selected context. Writes can change the cluster.'} There is no host shell, piping or redirection.</p>
    <div className="pg-examples" aria-label="Command starters"><span>Run a read</span>{readExamples.map(cmd =>
      <button className="pg-btn pg-example" key={cmd} type="button" disabled={busy || !namespace} onClick={() => {
        setCommand(cmd); setStdin(''); enableStdin(false); void run(cmd);
      }} aria-label={`Run ${cmd}`}><Play aria-hidden="true"/><code>{cmd}</code></button>)}</div>
    <div className="pg-examples" aria-label="Editable command examples"><span>Edit an example</span>{editExamples.map(cmd =>
      <button className="pg-btn pg-example" key={cmd} type="button" onClick={() => {
        setCommand(cmd); enableStdin(false); editor.current?.focus();
      }} aria-label={`Edit ${cmd}`}><Pencil aria-hidden="true"/><code>{cmd}</code></button>)}</div>
    <form className="pg-command-form" onSubmit={e => { e.preventDefault(); void run(command, (stdinEnabled || wantsStdin) && stdin ? stdin : undefined); }}>
      <label className="pg-command-input"><span aria-hidden="true">›</span><input aria-label="Kubernetes command" placeholder="kubectl get pods" ref={editor}
        autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} value={command} onChange={e => setCommand(e.target.value)}/></label>
      <button className="pg-btn pg-primary" type="submit" disabled={!command.trim() || busy}><CornerDownLeft aria-hidden="true"/>Run</button>
      {busy && <button className="pg-btn" type="button" onClick={cancel}><Square aria-hidden="true"/>Cancel</button>}
      <div className="ocp-stdin">
        {!wantsStdin && <label className="pg-check"><input type="checkbox" checked={stdinEnabled} onChange={e => enableStdin(e.target.checked)}/>Paste a manifest (requires <code>-f -</code>)</label>}
        {(stdinEnabled || wantsStdin) && <label>Standard input (optional)<textarea rows={5} value={stdin} onChange={e => setStdin(e.target.value)}
          spellCheck={false} placeholder="Paste multiline input, such as a YAML manifest for kubectl apply -f -"/></label>}
      </div>
    </form>
    <div className="pg-history">
      <label>History<select aria-label="Command history" value={selected} disabled={!history.length} onChange={e => {
        const id=Number(e.target.value);select(id);
        if(canFollow(history.find(h=>h.id===id)?.command??''))setShowGuide(true);
      }}>
        {!history.length && <option value="0">No runs yet</option>}{history.map(h => <option key={h.id} value={h.id}>#{h.id} · {h.state} · {h.command}</option>)}
      </select></label>
      <button className="pg-btn" type="button" disabled={!history.length || busy} onClick={() => { setHistory([]); select(0); }}>Clear history</button>
    </div>
    {busy && selected !== history[0].id && <small className="pg-hint">Run {history[0].id} is still running. Cancel stops that request.</small>}
    <small className="pg-hint">Last {HISTORY_LIMIT} runs, in memory only for this scope.</small>
    <button className="pg-btn ocp-guide-toggle" type="button" aria-expanded={showGuide} aria-controls={guideId} onClick={() => setShowGuide(!showGuide)}>
      <BookOpen aria-hidden="true"/>Illustrated walkthrough<ChevronDown aria-hidden="true"/></button>
    <div id={guideId} hidden={!showGuide}>{showGuide && <KubernetesReadPath runId={entry?.id} state={entry?.state} command={entry?.command} demo={demo} live={liveView}/>}</div>
    <ObservedCommandPath key={`path:${entry?.id}`} entry={entry} demo={demo}/>
    <CommandOutput key={`output:${entry?.id}`} entry={entry}/>
    {!liveView && entry?.state === 'Completed' && entry.result?.ok && !demo &&
      <Fragment key={`after:${entry.id}`}>{renderAfterRun?.(entry.command, entry.result)}</Fragment>}
  </section>;
}

export function PlaygroundCommands(props: Props) {
  return <ScopedCommands key={JSON.stringify([props.context, props.namespace])} {...props}/>;
}
