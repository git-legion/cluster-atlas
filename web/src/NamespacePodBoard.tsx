import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Activity, Box, ChevronLeft, ChevronRight, Cpu, Layers3, MemoryStick, Pause, Play, Search } from 'lucide-react';
import { DEMO, object, text, type Resource } from './model';
import { isPod, podUid } from './playground-data';
import { TelemetryCharts } from './TelemetryCharts';
import { PodCardLogs } from './PodCardLogs';
import { assignColors, EMPTY_SAMPLES, parseBatch, plotSeries, podHue, updateHistories, type Palette, type PodHistory, type Series, type Signal } from './pod-board-data';
import './namespace-pod-board.css';

type Props={context:string;namespace:string;resources:Resource[];partial:boolean};
const PAGE_SIZE=6;
const color=(slot:number)=>({'--pod-hue':podHue(slot)} as CSSProperties);
const clock=(t:number|string)=>new Date(t).toLocaleTimeString();
const scale=(v:number,metric:Signal)=>metric==='cpuMilli'?`${Number(v.toFixed(2))} mCPU`:
  v>=2**30?`${Number((v/2**30).toFixed(2))} GiB`:`${Number((v/2**20).toFixed(2))} MiB`;

const OverviewPlot=memo(function OverviewPlot({rows,signal,highlight}:{rows:Series[];signal:Signal;highlight:string}){
  const {lines,peak,start,end}=useMemo(()=>plotSeries(rows,signal),[rows,signal]);
  const [title,Icon]=signal==='cpuMilli'?['CPU across Pods',Cpu] as const:['Memory across Pods',MemoryStick] as const;
  return <section className="pb-plot" aria-label={title}><header><Icon aria-hidden="true"/><h3>{title}</h3>
    <span>{signal==='cpuMilli'?'millicores':'working set'}</span></header>
    {lines.length?<><div className="pb-chart-wrap">
      <div className="pb-ticks" aria-hidden="true"><span>{scale(peak,signal)}</span><span>0</span></div>
      <svg viewBox="0 0 300 100" preserveAspectRatio="none" role="img" aria-label={`${title}: ${lines.length} series, shared scale up to ${scale(peak,signal)}`}>
        {[6,50,94].map(y=><path key={y} d={`M0 ${y}H300`} className="pb-guide" vectorEffect="non-scaling-stroke"/>)}
        {lines.map(row=><g key={row.name} data-series={row.name} className="pb-ink" style={color(row.slot)} opacity={highlight&&highlight!==row.name?0.12:1}>
          <title>{row.name}</title><path d={row.path} vectorEffect="non-scaling-stroke" strokeWidth={row.name===highlight?3:2}/>
          {row.dots.map((p,i)=><circle key={i} cx={p.x} cy={p.y} r="1.8"/>)}
        </g>)}
      </svg></div>
      <div className="pb-times"><time>{clock(start)}</time>{start!==end&&<time>{clock(end)}</time>}</div></>:
      <p className="pb-empty"><Activity aria-hidden="true"/>No measurements yet</p>}
  </section>;
});

function useBatch(context:string,namespace:string,pods:Resource[],interval:number,enabled:boolean){
  const [histories,setHistories]=useState<Map<string,PodHistory>>(()=>new Map());
  const [info,setInfo]=useState({observedAt:'',source:'',warning:'',error:''});
  const latest=useRef(pods),breakLine=useRef(false);
  useEffect(()=>{latest.current=pods;},[pods]);
  const hasPods=pods.length>0;
  useEffect(()=>{
    if(!enabled||!hasPods){breakLine.current=true;return;}
    let active=true,timer:ReturnType<typeof setTimeout>,req:AbortController;
    const poll=async()=>{
      const start=Date.now();req=new AbortController();const timeout=setTimeout(()=>req.abort(),24000);
      try{
        const q=new URLSearchParams({context,namespace});
        const response=await fetch(`/api/namespace-metrics?${q}`,{signal:req.signal,cache:'no-store',mode:'same-origin',headers:{Accept:'application/json'}});
        const data=await response.json();
        if(!response.ok)throw Error(text(object(data).error)||`Metrics read failed (HTTP ${response.status}).`);
        const batch=parseBatch(data,namespace,context===DEMO);
        if(!active)return;
        const list=latest.current, gap=breakLine.current;breakLine.current=false;
        setHistories(prev=>updateHistories(prev,list,batch,context===DEMO,gap));
        setInfo({observedAt:batch.observedAt,source:batch.source,warning:batch.warning,error:''});
      }catch(e){
        if(!active)return;
        const list=latest.current;
        setHistories(prev=>updateHistories(prev,list,null,context===DEMO,false));
        setInfo(v=>({...v,error:req.signal.aborted?'Metrics read timed out.':e instanceof Error?e.message:'Could not read namespace metrics.'}));
      }finally{
        clearTimeout(timeout);
        if(active)timer=setTimeout(poll,Math.max(250,interval-(Date.now()-start)));
      }
    };
    void poll();return()=>{active=false;req?.abort();clearTimeout(timer);};
  },[context,namespace,interval,enabled,hasPods]);
  return {histories,info};
}

function Board({context,namespace,resources,partial}:Props){
  const pods=useMemo(()=>resources.filter(p=>isPod(p)&&p.namespace===namespace).sort((a,b)=>a.name.localeCompare(b.name)),[resources,namespace]);
  const [query,setQuery]=useState(''),[page,setPage]=useState(0),[interval,setInterval]=useState(5000);
  const [paused,setPaused]=useState(false),[hidden,setHidden]=useState(()=>document.hidden);
  const [focus,setFocus]=useState(''),[legend,setLegend]=useState(false);
  useEffect(()=>{const onChange=()=>setHidden(document.hidden);document.addEventListener('visibilitychange',onChange);return()=>document.removeEventListener('visibilitychange',onChange);},[]);
  const enabled=!paused&&!hidden;
  const {histories,info}=useBatch(context,namespace,pods,interval,enabled);
  const namesKey=JSON.stringify(pods.map(p=>p.name));
  const prevPalette=useRef<Palette>({slots:new Map(),next:0});
  const palette=useMemo(()=>assignColors(prevPalette.current,JSON.parse(namesKey) as string[]),[namesKey]);
  useEffect(()=>{prevPalette.current=palette;},[palette]);
  const cards=useMemo(()=>pods.map(pod=>{
    const historic=histories.get(pod.name),uid=podUid(pod)||(context===DEMO?historic?.uid:'')||'';
    const data=uid&&uid===historic?.uid?historic:undefined;
    return {pod,uid,slot:palette.slots.get(pod.name)!,samples:data?.samples??EMPTY_SAMPLES,measured:!!data?.available};
  }),[pods,histories,context,palette]);
  const rows=useMemo(()=>cards.map(c=>({name:c.pod.name,slot:c.slot,samples:c.samples})),[cards]);
  const filtered=cards.filter(c=>c.pod.name.includes(query.toLowerCase().trim())),pages=Math.max(1,Math.ceil(filtered.length/PAGE_SIZE));
  const current=Math.min(page,pages-1),shown=filtered.slice(current*PAGE_SIZE,(current+1)*PAGE_SIZE);
  const measured=cards.filter(c=>c.measured).length,activeFocus=palette.slots.has(focus)?focus:'';
  return <section className="pod-board" aria-label="All Pods dashboard">
    <header className="pb-bar"><div><span className="hc-overline"><Layers3 aria-hidden="true"/>Namespace monitor</span>
      <h2>All Pods</h2><p>{namespace} · {pods.length} {pods.length===1?'Pod':'Pods'} · {context===DEMO?'Simulated data':context}</p></div>
      <div className="pb-controls"><label>Refresh interval<select value={interval} onChange={e=>setInterval(Number(e.target.value))}><option value={5000}>5 seconds</option><option value={10000}>10 seconds</option></select></label>
        <button type="button" onClick={()=>setPaused(v=>!v)}>{paused?<Play/>:<Pause/>}{paused?'Resume updates':'Pause updates'}</button></div></header>
    <div className="pb-observation" role="status"><i data-live={enabled&&!info.error}/>
      {paused?'Paused':hidden?'Paused while hidden':!pods.length?'No Pods to monitor':info.error?'Metrics unavailable':info.observedAt?'Following':'Reading…'}
      {info.observedAt&&<> · {measured}/{pods.length} measured · last poll <time dateTime={info.observedAt}>{clock(info.observedAt)}</time></>}
      {info.source&&` · ${info.source}`}</div>
    {partial&&<p className="pb-notice">Inventory is partial. Only Pods visible to this context are shown.</p>}
    {(info.error||info.warning)&&<p className="pb-notice" role="status">{info.error||info.warning}</p>}
    {!pods.length?<p className="pb-empty">No Pods visible in this namespace.</p>:<>
      <div className="pb-overview"><OverviewPlot rows={rows} signal="cpuMilli" highlight={activeFocus}/><OverviewPlot rows={rows} signal="memoryBytes" highlight={activeFocus}/></div>
      <div className="pb-legend"><button aria-expanded={legend} onClick={()=>setLegend(v=>!v)}>{legend?'Hide':'Show'} color legend ({rows.length})</button>
        {activeFocus&&<button onClick={()=>setFocus('')}>Clear highlight · {activeFocus}</button>}
        {legend&&<div className="pb-swatches" aria-label="Pod color legend">{rows.map(r=><button style={color(r.slot)} key={r.name} aria-pressed={activeFocus===r.name} onClick={()=>setFocus(activeFocus===r.name?'':r.name)}>
          <i className="pb-dot"/>#{r.slot+1} {r.name}</button>)}</div>}</div>
      <div className="pb-bar"><div><h3>Pod cards</h3><p>Each card follows one container’s logs. Switch containers inside the card.</p></div>
        <label className="pb-filter"><Search aria-hidden="true"/><input type="search" aria-label="Filter Pod cards" placeholder="Find a Pod…" value={query} onChange={e=>{setQuery(e.target.value);setPage(0);}}/></label></div>
      <div className="pb-pager"><span>{filtered.length?`${1+current*PAGE_SIZE}–${Math.min(filtered.length,(current+1)*PAGE_SIZE)} of ${filtered.length} Pods`:'No matching Pods'}</span>
        {pages>1&&<><button aria-label="Previous Pod cards" disabled={!current} onClick={()=>setPage(current-1)}><ChevronLeft/></button>
          <span>Page {current+1} / {pages}</span><button aria-label="Next Pod cards" disabled={current+1===pages} onClick={()=>setPage(current+1)}><ChevronRight/></button></>}</div>
      <div className="pb-grid">{shown.map(({pod,slot,samples,uid,measured})=>
        <article className="pb-card" aria-label={`Pod ${pod.name}`} key={JSON.stringify([pod.name,uid])} style={color(slot)}>
          <header><span className="pb-badge"><Box aria-hidden="true"/>#{slot+1}</span><div><h4>{pod.name}</h4>
            <p>{pod.status||'Unknown status'} · {text(object(pod.manifest.spec).nodeName)||'No assigned node'}</p></div></header>
          <TelemetryCharts samples={samples} simulated={context===DEMO}/>
          {!measured&&info.observedAt&&<p className="pb-card-note">No current CPU or memory reading for this Pod.</p>}
          <PodCardLogs context={context} namespace={namespace} pod={pod} uid={uid} interval={interval} enabled suspended={paused}/>
        </article>)}</div>
    </>}
  </section>;
}
export function NamespacePodBoard(props:Props){
  return <Board key={JSON.stringify([props.context,props.namespace])} {...props}/>;
}
