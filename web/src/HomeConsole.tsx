import { useEffect, useMemo, useState } from 'react';
import { Activity, FileText, SquareTerminal } from 'lucide-react';
import { DEMO, type Resource } from './model';
import { containers, isPod, isRunning, podUid } from './playground-data';
import { PlaygroundTerminal } from './PlaygroundTerminal';
import type { Observation, PodTarget } from './telemetry-history';
import { WorkloadTelemetry } from './WorkloadTelemetry';
import './playground.css';
import './home-console.css';

type Props = { context: string; namespace: string; resources: Resource[] };
const sourceKey = (uid: string, container: string) => JSON.stringify([uid, container]);
const isDeployment = (r: Resource) => r.kind === 'Deployment' && r.apiVersion === 'apps/v1';

function WorkloadConsole({ context, namespace, node, pods, interval, setInterval }: Omit<Props, 'resources'> & {
  node: Resource; pods: Map<string, Resource>; interval: number; setInterval: (n: number) => void;
}) {
  const [observation, setObservation] = useState<Pick<Observation, 'uid' | 'pods'> | null>(null);
  const [shell, setShell] = useState('sh');
  const [selected, setSelected] = useState(() => {
    const choices = containers(node), first = choices.find(c => !c.unavailable) ?? choices[0];
    return isPod(node) && podUid(node) && first ? sourceKey(podUid(node), first.name) : '';
  });
  const uid = podUid(node) || observation?.uid || '';
  // Deployment membership comes from the same observation as the charts: the
  // server verifies the Deployment → ReplicaSet → Pod chain by controller UID.
  // Do not infer membership from names/labels or start a poll per replica.
  const members: PodTarget[] = observation?.pods ?? (isPod(node) && uid ? [
    { uid, name: node.name, containers: containers(node).map(c => c.name) },
  ] : []);
  const sources = members.flatMap(member => {
    const pod = pods.get(member.name);
    if (podUid(pod) && podUid(pod) !== member.uid) return [];
    return member.containers.map(container => ({
      key: sourceKey(member.uid, container), member, container, pod,
    }));
  });
  const source = sources.find(s => s.key === selected);
  const currentKey = source?.key || '';
  const containerState = containers(source?.pod).find(c => c.name === source?.container);
  const unavailable = !source ? 'Choose a container source to connect.' :
    !source.pod || (!podUid(source.pod) && context !== DEMO) ? 'Pod identity is not available in the namespace inventory.' :
    !isRunning(source.pod) ? 'A non-terminating Running Pod is required for a terminal.' :
    !containerState ? 'Container is not present in the Pod inventory.' :
    containerState.unavailable ? `The selected container is ${containerState.unavailable}. Select a running container.` : '';

  return <>
    <div className="hc-source-bar" id="home-source" tabIndex={-1}>
      <label className="hc-field">Container source
        <select value={selected} disabled={!sources.length} onChange={e => setSelected(e.target.value)}>
          <option value="">{sources.length ? 'Choose a Pod / container' : 'No confirmed containers yet'}</option>
          {selected && !source && <option value={selected}>Previously selected container (unavailable)</option>}
          {sources.map(s => <option key={s.key} value={s.key}>{s.member.name} / {s.container}</option>)}
        </select>
      </label>
      <div className="hc-identity"><span>Workload UID <code>{uid || 'Awaiting first observation'}</code></span>
        {source && <span>Source Pod UID <code>{source.member.uid}</code></span>}</div>
    </div>
    <WorkloadTelemetry key={currentKey} context={context} node={node} interval={interval} setInterval={setInterval}
      embedded={{ source: currentKey, sourceLabel: source ? `${source.member.name} / ${source.container}` : '',
        observedUID: uid, logsId: 'home-logs', onObservation: setObservation }}/>
    <section className="hc-terminal" id="home-terminal" aria-label="Home terminal" tabIndex={-1}>
      <div className="hc-terminal-bar"><div><span className="hc-overline">Terminal target</span>
        <p>{source ? <code>{namespace}/{source.member.name}:{source.container}</code> : 'No container selected'}</p></div>
        <a href="#home-source">Change source</a>
        <label className="hc-field">Terminal shell<select value={shell} onChange={e => setShell(e.target.value)}><option>sh</option><option>bash</option></select></label>
      </div>
      <div className="pg-workspace">
        <PlaygroundTerminal key={JSON.stringify([currentKey, shell, unavailable])} context={context} namespace={namespace}
          pod={source?.member.name || ''} container={source?.container || ''} shell={shell} unavailable={unavailable}/>
      </div>
    </section>
  </>;
}

function ScopedConsole({ context, namespace, resources }: Props) {
  const { workloads, pods } = useMemo(() => {
    const workloads = resources.filter(r => context && namespace && r.namespace === namespace && (isPod(r) || isDeployment(r)))
      .sort((a, b) => a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind));
    return { workloads, pods: new Map(workloads.filter(isPod).map(p => [p.name, p])) };
  }, [context, namespace, resources]);
  const [chosen, setChosen] = useState('');
  const [interval, setInterval] = useState(5000);
  const node = workloads.find(w => w.id === chosen) ?? workloads.find(w => isPod(w) && isRunning(w) && containers(w).some(c => !c.unavailable)) ?? workloads[0];
  // Pin the initial default as soon as the inventory arrives. New resources
  // must not steal an active terminal just by sorting before its target.
  useEffect(() => { setChosen(node?.id || ''); }, [node?.id]);

  return <section className="home-console" aria-label="Namespace console">
    <header className="hc-header" id="home-monitor" tabIndex={-1}>
      <div><span className="hc-overline"><Activity aria-hidden="true"/>Namespace console</span><h2>Workload monitor</h2>
        <p>{context === DEMO ? 'Demo · simulated' : context || 'No context'} <span aria-hidden="true">/</span> {namespace || 'No namespace selected'}</p></div>
      {node && <nav aria-label="Console quick links" className="hc-links">
        <a href="#home-monitor"><Activity aria-hidden="true"/>Monitor</a><a href="#home-logs"><FileText aria-hidden="true"/>Logs</a>
        <a href="#home-terminal"><SquareTerminal aria-hidden="true"/>Terminal</a>
      </nav>}
    </header>
    {node ? <>
      <label className="hc-field hc-workload">Monitored workload
        <select value={node.id} onChange={e => setChosen(e.target.value)}>
          {['Pod', 'Deployment'].map(kind => {
            const group = workloads.filter(w => w.kind === kind);
            return group.length > 0 && <optgroup key={kind} label={`${kind}s`}>{group.map(w =>
              <option key={w.id} value={w.id}>{w.kind} / {w.name}</option>)}</optgroup>;
          })}
        </select>
      </label>
      <WorkloadConsole key={JSON.stringify([node.id, node.kind, node.name, podUid(node)])}
        {...{ context, namespace, node, pods, interval, setInterval }}/>
    </> : <p className="hc-empty">{!context || !namespace ? 'Choose a context and namespace to view workloads.' :
      'No Pods or Deployments visible in this namespace.'}</p>}
  </section>;
}

export function HomeConsole(props: Props) {
  return <ScopedConsole key={JSON.stringify([props.context, props.namespace])} {...props}/>;
}
