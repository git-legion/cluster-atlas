import { useEffect, useRef, useState } from 'react';
import { Activity, Pause, Play, Radio, X } from 'lucide-react';
import { DEMO, object, text, type Resource } from './model';
import { TelemetryCharts, type ActivityPoint, type TelemetryPoint } from './TelemetryCharts';
import { addedLogs, addPoint, eventCounts, logLines, metricPoint, parseObservation, type Observation } from './telemetry-history';
import './workload-telemetry.css';

type EmbeddedFeed = {
  source: string; sourceLabel: string; logsId: string; observedUID: string;
  onObservation: (o: Pick<Observation, 'uid' | 'pods'>) => void;
};
type Props = { context:string; node:Resource; interval:number; setInterval:(n:number)=>void; close?:()=>void; embedded?: EmbeddedFeed };
const logKey=(uid:string,name:string)=>JSON.stringify([uid,name]);
const date=(v:string)=>{const t=Date.parse(v);return Number.isFinite(t)?new Date(t).toLocaleTimeString():'Not reported';};
class ReadError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
async function json(url:string,signal:AbortSignal) {
  const res=await fetch(url,{signal,cache:'no-store',mode:'same-origin',headers:{Accept:'application/json'}});
  const d=object(await res.json());
  if(!res.ok)throw new ReadError(text(d.error).slice(0,320)||`Read failed (HTTP ${res.status}).`,res.status);
  return d;
}

// Mounted only for the open chart target, keyed by context, workload and UID.
export function WorkloadTelemetry({context,node,interval,setInterval,close,embedded}:Props) {
  const {namespace,name,kind}=node;
  const uid=text(object(node.manifest.metadata).uid) || embedded?.observedUID || '';
  const onObservation=embedded?.onObservation, pinLogUID=!!embedded;
  const pinned=useRef(uid), previousEvents=useRef<Map<string,number>|null>(null), previousLogs=useRef<string[]|null>(null);
  const [obs,setObs]=useState<Observation|null>(null), [samples,setSamples]=useState<TelemetryPoint[]>([]), [activity,setActivity]=useState<ActivityPoint[]>([]);
  const [logTarget,setLogTarget]=useState(''), [tail,setTail]=useState(''), [logNotice,setLogNotice]=useState('');
  const [error,setError]=useState(''), [paused,pause]=useState(false), [reading,setReading]=useState(false);
  const [unchanged,setUnchanged]=useState(false);
  const lastMetric=useRef('');
  const previousPartial=useRef(false);
  const interrupted=useRef(false);
  const selectLog=(key:string)=>{
    previousLogs.current=null; setLogTarget(key);setTail('');setLogNotice('');
    setActivity(a=>a.map(point=>({...point,logs:null})));
  };
  useEffect(()=>{
    if(paused)return;
    let active=true,timer:ReturnType<typeof setTimeout>,req:AbortController;
    const poll=async()=>{
      const start=Date.now(); req=new AbortController();const {signal}=req;
      const timeout=setTimeout(()=>req.abort(),24000);
      setReading(true);
      let received=false;
      try{
        const q=new URLSearchParams({context,namespace,kind,name});
        if(pinned.current)q.set('uid',pinned.current);
        const data=await json(`/api/telemetry?${q}`,signal);
        if(pinLogUID && pinned.current && typeof data.uid==='string' && data.uid!==pinned.current)
          throw new ReadError('The selected workload UID no longer matches.',404);
        const v=parseObservation(data,pinned.current);
        if(!active)return;
        pinned.current=v.uid;
        const at=Date.parse(v.observedAt);
        const counts=eventCounts(previousEvents.current,v.events,previousPartial.current||!!v.eventsWarning);
        previousEvents.current=new Map(v.events.map(e=>[e.uid,e.count]));
        previousPartial.current=!!v.eventsWarning;
        setObs(v);onObservation?.({uid:v.uid,pods:v.pods});setError('');received=true;
        const point=metricPoint(v);
        const breakLine=interrupted.current;
        if(v.metricAt && v.metricAt!==lastMetric.current)interrupted.current=false;
        setSamples(s=>{
          const last=s.at(-1);
          const gapped=last && breakLine && point.time>last.time+1 ? addPoint(s,{time:last.time+1,cpuMilli:null,memoryBytes:null}) : s;
          return addPoint(gapped,point);
        });
        setUnchanged(!!v.metricAt&&lastMetric.current===v.metricAt);
        if(v.metricAt)lastMetric.current=v.metricAt;
        setActivity(s=>addPoint(s,{time:at,...counts,logs:null}));
        if(logTarget){
          const pod=v.pods.find(p=>p.containers.some(c=>logKey(p.uid,c)===logTarget));
          const container=pod?.containers.find(c=>logKey(pod.uid,c)===logTarget);
          if(!pod||!container){
            // Never silently follow a replacement Pod or a different replica.
            previousLogs.current=null;setTail('');setLogNotice('Selected container is no longer visible. Choose another log source.');
          }else{
            const params=new URLSearchParams({context,namespace,name:pod.name,container});
            if(pinLogUID)params.set('uid',pod.uid);
            const log=await json(`/api/pod-logs?${params}`,signal);
            if(!active)return;
            if(typeof log.text!=='string')throw Error('Invalid log tail.');
            const lines=logLines(log.text);
            const added=addedLogs(previousLogs.current,lines);
            previousLogs.current=lines;
            setTail(log.text);setLogNotice(log.truncated?'Showing the bounded tail; earlier lines were omitted.':'');
            setActivity(s=>s.map(p=>p.time===at?{...p,logs:added}:p));
          }
        }
      }catch(e){
        if(!active)return;
        const msg=signal.aborted?'The read timed out.':e instanceof Error?e.message:'Read failed.';
        previousLogs.current=null;
        if(received){setLogNotice(`Log read failed: ${msg}`);if(pinLogUID)setTail('');}
        else{
          setError(msg);previousEvents.current=null;setUnchanged(false);
          if(onObservation && e instanceof ReadError && e.status===404){
            // The namespace watch may not have delivered the replacement yet.
            // Retire this UID's history and sources, including any open Home TTY.
            onObservation({uid:pinned.current,pods:[]});setObs(null);setSamples([]);setActivity([]);
            setLogTarget('');setLogNotice('');setTail('');lastMetric.current='';
          }else{
            const time=Date.now();
            setSamples(s=>addPoint(s,{time,cpuMilli:null,memoryBytes:null}));
            setActivity(s=>addPoint(s,{time,normal:null,warning:null,logs:null}));
          }
        }
      }finally{
        clearTimeout(timeout);
        if(active){setReading(false);timer=setTimeout(poll,Math.max(250,interval-(Date.now()-start)));}
      }
    };
    void poll();
    return ()=>{active=false;clearTimeout(timer);req?.abort();};
  },[context,namespace,kind,name,interval,paused,logTarget,onObservation,pinLogUID]);

  const togglePause=()=>{
    previousEvents.current=null;previousLogs.current=null;setReading(false);
    if(!paused)interrupted.current=true;
    pause(p=>!p);
  };
  const options=obs?.pods.flatMap(p=>p.containers.map(c=>({id:logKey(p.uid,c),label:`${p.name} / ${c}`})))??[];
  const events=[...(obs?.events??[])].sort((a,b)=>(Date.parse(b.at)||0)-(Date.parse(a.at)||0));
  return <section className="workload-telemetry" aria-label="Workload telemetry">
    <header className="wt-heading"><div><span className="wt-kicker"><Activity/>LIVE TELEMETRY {context===DEMO&&' / SIMULATED'}</span><h3>{name}</h3><span>{kind} · {namespace}</span></div>
      {close&&<button className="icon-button" aria-label="Close live charts" onClick={close}><X/></button>}</header>
    <div className="wt-controls"><label>Refresh interval<select value={interval} onChange={e=>setInterval(Number(e.target.value))}><option value={5000}>5 seconds</option><option value={10000}>10 seconds</option></select></label>
      <button className="mon-button" onClick={togglePause}>{paused?<Play/>:<Pause/>}{paused?'Resume sampling':'Pause sampling'}</button>
      <span className="wt-indicator" data-state={paused?'paused':error?'error':'live'}><i/>{paused?'Paused':reading?'Reading…':error?'Read failed':'Following'}</span></div>
    {error&&<p className="wt-warning" role="status">{error} {obs?'Showing the last successful observation.':''}</p>}
    {obs&&<>
      <p className="wt-meta">Last poll <time dateTime={obs.observedAt}>{date(obs.observedAt)}</time> · {obs.measuredPods}/{obs.podCount} Pods measured
        {obs.metricAt&&<> · {obs.metricSource||'Metrics sample'} <time dateTime={obs.metricAt}>{date(obs.metricAt)}</time></>}
        {unchanged&&' · Waiting for a newer metrics sample'}</p>
      {[...new Set([obs.podsWarning,obs.metricsWarning,obs.eventsWarning].filter(Boolean))].map(w=><p className="wt-warning" key={w}>{w}</p>)}
    </>}
    <TelemetryCharts samples={samples} activity={activity} simulated={context===DEMO}/>
    <div className="wt-feeds">
      <section><h4><Radio/>Workload events</h4>
        {events.length?<ol className="wt-events" aria-label="Recent workload events">{events.slice(0,12).map(e=><li key={e.uid} data-warning={e.type==='Warning'}>
          <strong>{e.reason||e.type}</strong><span>×{e.count} · {e.subject}</span><small>{date(e.at)}</small>
        </li>)}</ol>:<p>{!obs?'Waiting for the first poll.':obs.eventsWarning?'Event data unavailable.':'No events reported for this workload.'}</p>}
      </section>
      <section id={embedded?.logsId} tabIndex={embedded?-1:undefined}><h4>{embedded?'Live container logs':'Container log activity'}</h4>
      {embedded ? <><p>{embedded.sourceLabel || 'Select a container source above.'}{context===DEMO && ' · Simulated logs'}</p>
        <button className="mon-button" type="button" disabled={!embedded.source}
        onClick={()=>{selectLog(logTarget?'':embedded.source);if(!logTarget)pause(false);}}>
        {logTarget?'Stop following logs':'Read & follow logs'}</button></> : <label>Log source<select value={logTarget} onChange={e=>selectLog(e.target.value)}>
        <option value="">Off · select a container</option>
        {logTarget&&!options.some(o=>o.id===logTarget)&&<option value={logTarget}>Previously selected container (unavailable)</option>}
        {options.map(o=><option key={o.id} value={o.id}>{o.label}</option>)}
      </select></label>}
      {logNotice&&<p className="wt-warning">{logNotice}</p>}
      {logTarget?<pre className="wt-tail" tabIndex={0} aria-label="Telemetry log tail">{tail||'No lines received.'}</pre>:<p>{embedded?'Logs are off. Choose a container source, then read its tail at the chart refresh interval.':'Follow one container to plot new log lines beside workload events.'}</p>}
      </section>
    </div>
  </section>;
}
