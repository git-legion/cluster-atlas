import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Activity, ArrowLeft, ArrowRight, Box, Boxes, Cable, Container, Database, FileCode2, GitBranch, Layers, ListTree, LockKeyhole, Monitor, Network, Pause, Play, RotateCcw, ScrollText, Server, ShieldCheck, TerminalSquare, Waypoints } from 'lucide-react';
import { components, readKind, walkthroughs, type ComponentId, type FlowKind, type FlowState, type Hop } from './command-flow';
import { mapLayout, wire } from './command-flow-layout';
import './command-flow.css';

const icons = {
  browser: Monitor, atlas: TerminalSquare, manifest: FileCode2, client: TerminalSquare, api: Server, access: LockKeyhole,
  admission: ShieldCheck, etcd: Database, store: Database, deployment: Layers, replica: Boxes, scheduler: ListTree,
  kubelet: Activity, runtime: Container, cni: Cable, pod: Box, logFiles: ScrollText, endpoints: GitBranch, proxy: Waypoints, rules: Network,
};
const TICK = 3200;
const reduceQuery = '(prefers-reduced-motion: reduce)';
const prefersReduced = () => window.matchMedia?.(reduceQuery).matches ?? false;
const outcomeNodes: ComponentId[] = ['browser', 'atlas', 'api', 'kubelet'];
const two = (n: number) => String(n).padStart(2, '0');

function MapBoard({ nodes, steps = [], index = 0, playing = false, visit, onKeyDown }: {
  nodes: ComponentId[]; steps?: Hop[]; index?: number; playing?: boolean;
  visit?: (i: number) => void; onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
}) {
  const ref = useRef<HTMLDivElement>(null), [width, setWidth] = useState(600);
  const id = useId();
  useLayoutEffect(() => {
    const el = ref.current!;
    const fit = () => { if (el.clientWidth > 0) setWidth(el.clientWidth); };
    fit();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(fit);
      if (typeof observer.unobserve === 'function') {
        observer.observe(el); return () => observer.unobserve(el);
      }
    }
    window.addEventListener('resize', fit); return () => window.removeEventListener('resize', fit);
  }, []);
  const map = mapLayout(width, nodes), step = steps[index];
  const position = (b: { x: number; y: number; w: number; h: number }): CSSProperties =>
    ({ left: `${100 * b.x / width}%`, top: b.y, width: `${100 * b.w / width}%`, height: b.h });
  const currentPath = step && wire(map, step);
  // Only adjacent hops are ghosted: a large rollout remains readable and
  // doesn't look like one synchronous request traversing every component.
  const neighbors = [steps[index - 1], steps[index + 1]].filter((s): s is Hop => !!s);
  return <div ref={ref} className="cf-map" style={{ height: map.height }} role="group" aria-label="Protocol map"
    tabIndex={steps.length ? 0 : undefined} onKeyDown={onKeyDown} data-playing={playing} data-stacked={map.stacked}>
    {map.lanes.map((lane, zone) => <div key={lane.name} className={`cf-lane cf-zone-${zone}`} style={position(lane)}>
      <div className="cf-lane-label"><span>{two(zone + 1)}</span> {lane.name}</div>
    </div>)}
    <svg className="cf-wires" viewBox={`0 0 ${width} ${map.height}`} preserveAspectRatio="none" aria-hidden="true">
      <defs><marker id={id} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0 L8 4 L0 8 Z" fill="var(--cf-signal)"/></marker></defs>
      {neighbors.map((s, i) => <path className="cf-ghost-wire" d={wire(map, s)} key={i}/>)}
      {currentPath && <g key={index}>
        <path className="cf-wire-halo" d={currentPath}/>
        <path className="cf-wire" d={currentPath} markerEnd={`url(#${id})`}/>
        <path className="cf-packet" pathLength={100} d={currentPath}/>
      </g>}
    </svg>
    {nodes.map(node => {
      const pin = map.pins[node]!, Icon = icons[node], name = components[node][1];
      let first = steps.findIndex(s => s.to === node);
      if (first < 0) first = steps.findIndex(s => s.from === node);
      const phase = step?.to === node ? 'target' : step?.from === node ? 'source' : first < 0 ? 'off' : 'standby';
      return <button key={node} className={`cf-node cf-zone-${pin.zone}`} style={position(pin)} type="button" disabled={first < 0}
        data-node={node} data-phase={phase} onClick={() => visit?.(first)}
        aria-label={first < 0 ? `${name}: ${step ? 'not on this path' : 'no inferred activity'}` : `Inspect ${name}: step ${first + 1}`}
        title={first < 0 ? step ? 'Not involved in this protocol' : 'No route inferred' : `Jump to step ${first + 1}: ${steps[first].title}`}>
        <Icon aria-hidden="true"/><span>{name}</span>
      </button>;
    })}
  </div>;
}

function Player({ kind, auto, demo }: { kind: FlowKind; auto: boolean; demo: boolean }) {
  const { title, caption, nodes, steps } = walkthroughs[kind];
  const [index, setIndex] = useState(0), [playing, setPlaying] = useState(() => auto && !prefersReduced());
  const [replay, setReplay] = useState(0), last = steps.length - 1, step = steps[index];
  useEffect(() => {
    const media = window.matchMedia?.(reduceQuery);
    const update = () => { if (media?.matches) setPlaying(false); };
    media?.addEventListener?.('change', update);
    return () => media?.removeEventListener?.('change', update);
  }, []);
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      if (index === last) setPlaying(false);
      else setIndex(index + 1);
    }, TICK);
    return () => window.clearTimeout(timer);
  }, [playing, index, last, replay]);
  function visit(i: number) { setPlaying(false); setIndex(Math.max(0, Math.min(last, i))); }
  function restart() { setIndex(0); setReplay(n => n + 1); setPlaying(!prefersReduced()); }
  function toggle() {
    if (!playing && index === last) { setIndex(0); setReplay(n => n + 1); }
    setPlaying(!playing);
  }
  function keys(e: KeyboardEvent<HTMLDivElement>) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    switch (e.key) {
      case 'ArrowRight': visit(index + 1); break;
      case 'ArrowLeft': visit(index - 1); break;
      case 'Home': visit(0); break;
      case 'End': visit(last); break;
      case ' ': if (e.target !== e.currentTarget) return; toggle(); break;
      default: return;
    }
    e.preventDefault();
  }
  return <>
    <div className="cf-intro"><h4>{title}</h4><p>{caption}</p>
      {kind === 'rollout' && <p className="cf-example">Example only: <code>kubectl apply -f deployment.yaml</code></p>}
    </div>
    <div className="cf-transport" role="group" aria-label="Playback controls">
      <button type="button" onClick={toggle} aria-label={playing ? 'Pause walkthrough' : 'Play walkthrough'}>{playing ? <Pause/> : <Play/>}{playing ? 'Pause' : 'Play'}</button>
      <button type="button" onClick={restart} aria-label="Replay walkthrough"><RotateCcw/>Replay</button>
      <div className="cf-steppers">
        <button type="button" aria-label="Previous step" disabled={index === 0} onClick={() => visit(index - 1)}><ArrowLeft/></button>
        <span><b>{two(index + 1)}</b> / {two(steps.length)}</span>
        <button type="button" aria-label="Next step" disabled={index === last} onClick={() => visit(index + 1)}><ArrowRight/></button>
      </div>
    </div>
    <MapBoard key={replay} nodes={nodes} steps={steps} index={index} playing={playing} visit={visit} onKeyDown={keys}/>
    <div className="cf-caption" aria-live={playing ? 'off' : 'polite'} aria-atomic="true">
      <span className="cf-step-number">{two(index + 1)}</span><div>
        <div className="cf-hop">{components[step.from][1]} <ArrowRight aria-label="to"/> {components[step.to][1]}</div>
        <strong>{step.title}</strong><p>{step.detail}</p></div>
    </div>
    <label className="cf-scrub"><span>Seek</span><input type="range" min={1} max={steps.length} value={index + 1}
      aria-label="Walkthrough step" aria-valuetext={`Step ${index + 1} of ${steps.length}: ${step.title}`}
      onChange={e => visit(Number(e.target.value) - 1)}/></label>
    <p className="cf-footnote">Click a component to inspect its step. On the focused map: ← / → step, Space plays or pauses.
      {demo && (kind === 'get' || kind === 'logs') && ' Demo reads fixtures; it does not run kubectl or contact a cluster.'}</p>
  </>;
}

type Props = { command?: string; state?: FlowState; runId?: number; demo?: boolean; live?:ReactNode };
type Choice = FlowKind | 'outcome' | 'live';
const choices = [['get', 'Resource read'], ['logs', 'Pod logs'], ['rollout', 'Deployment rollout']] as const;
function Explorer({ command = '', state, demo = false, live }: Props) {
  const initial: Choice = live ? 'live' : state === 'Completed' ? readKind(command) ?? 'outcome' : state ? 'outcome' : 'get';
  const [choice, setChoice] = useState<Choice>(initial), [auto, setAuto] = useState(state === 'Completed');
  const choose = (next: Choice) => { setChoice(next); setAuto(true); };
  const rollout = choice === 'rollout' || choice === 'service';
  return <section className="cf-explorer" aria-label="Kubernetes protocol walkthrough">
    <header className="cf-heading"><div className="cf-emblem"><Waypoints aria-hidden="true"/></div><div>
      <div className="cf-eyebrow">Kubernetes internals</div><h3>Illustrated walkthrough</h3></div><span className="cf-badge">{choice==='live' ? demo?'Simulation':'Live run' : 'Illustration'}</span>
    </header>
    <p className="cf-subtitle">{choice==='live' ? demo ? 'Offline preview using simulated placement and events. No cluster is contacted.' :
      'Follow this command to the API server, then follow the workload as Kubernetes reports its placement and events.' :
      'A typical Kubernetes protocol, not a trace of this command. The command path explorer shows what Atlas actually reports.'}</p>
    <div className="cf-choices" role="group" aria-label="Choose a walkthrough">
      {live && <button type="button" aria-pressed={choice==='live'} onClick={()=>choose('live')}>{demo?'Simulated run':'Live run'}</button>}
      {initial === 'outcome' && <button type="button" aria-pressed={choice === 'outcome'} onClick={() => choose('outcome')}>Run outcome</button>}
      {choices.map(([kind, label]) => <button type="button" key={kind} aria-pressed={kind === 'rollout' ? rollout : choice === kind} onClick={() => choose(kind)}>
        {label}{kind === 'rollout' && <small>no write</small>}</button>)}
    </div>
    {rollout && <div className="cf-branches" role="group" aria-label="Deployment walkthrough paths">
      <GitBranch aria-hidden="true"/><button type="button" aria-pressed={choice === 'rollout'} onClick={() => choose('rollout')}>Rollout path</button>
      <button type="button" aria-pressed={choice === 'service'} onClick={() => choose('service')}>Optional Service routing</button>
    </div>}
    {choice==='live' ? live : choice !== 'outcome' ? <Player key={choice} kind={choice} auto={auto} demo={demo}/> : <>
      <div className="cf-intro"><h4>{state === 'Running' ? 'Waiting for the command outcome' : `${state} · no internal path inferred`}</h4>
        <p>{state === 'Canceled' ? 'The browser stopped waiting. Server completion is unknown.' : state === 'Failed' ?
          'A command failure does not establish where execution stopped.' : 'No internal route is known for this run.'}
          {' '}No route is drawn. Select a guide above to explore the protocol independently.</p></div>
      <MapBoard nodes={outcomeNodes}/>
    </>}
  </section>;
}

export function KubernetesReadPath(props: Props) {
  // A new run or history selection starts its own player, even if the verb
  // matches. A failure/cancel never inherits a successful animation.
  return <Explorer key={JSON.stringify([props.runId, props.command, props.live?'live':props.state])} {...props}/>;
}
