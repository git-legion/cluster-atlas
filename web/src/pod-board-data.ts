import { object, type Resource } from './model';
import { podUid } from './playground-data';
import { addPoint } from './telemetry-history';
import type { TelemetryPoint } from './TelemetryCharts';

type Reading={name:string;uid:string;point:TelemetryPoint};
export type Batch={observedAt:string;source:string;warning:string;readings:Map<string,Reading>};
export type PodHistory={uid:string;available:boolean;samples:TelemetryPoint[]};
export const EMPTY_SAMPLES:TelemetryPoint[]=[];
const timestamp=(x:unknown):x is string=>typeof x==='string'&&Number.isFinite(Date.parse(x));
const quantity=(x:unknown):x is number=>typeof x==='number'&&Number.isFinite(x)&&x>=0;

export function parseBatch(raw:unknown,namespace:string,demo:boolean):Batch {
  const d=object(raw);
  if(d.namespace!==namespace||d.simulated!==demo||!timestamp(d.observedAt)||!Array.isArray(d.pods))throw Error('The metrics response does not match this namespace.');
  const readings=new Map<string,Reading>();
  for(const entry of d.pods){
    const r=object(entry);
    if(typeof r.name!=='string'||!r.name||typeof r.uid!=='string'||!r.uid||!timestamp(r.metricAt)||
      !quantity(r.cpuMilli)||!quantity(r.memoryBytes)||readings.has(r.name))throw Error('Invalid Pod identity or measurement in the metrics response.');
    readings.set(r.name,{uid:r.uid,name:r.name,point:{time:Date.parse(r.metricAt),cpuMilli:r.cpuMilli,memoryBytes:r.memoryBytes}});
  }
  return {observedAt:d.observedAt,source:typeof d.source==='string'?d.source:'',warning:typeof d.warning==='string'?d.warning:'',readings};
}

function gap(points:TelemetryPoint[]) {
  const last=points.at(-1);
  return last&&last.cpuMilli!==null?addPoint(points,{time:last.time+1,cpuMilli:null,memoryBytes:null}):points;
}

// Join to the current inventory, never just a reused Pod name. Only offline
// fixtures may learn a missing UID by name from the simulated response.
export function updateHistories(previous:Map<string,PodHistory>,pods:Resource[],batch:Batch|null,demo:boolean,interrupted:boolean){
  const next=new Map<string,PodHistory>();
  for(const pod of pods){
    const r=batch?.readings.get(pod.name), old=previous.get(pod.name);
    const uid=podUid(pod)||(demo?(r?.uid||old?.uid||''):'');
    let samples=(uid&&uid===old?.uid)?old.samples:EMPTY_SAMPLES;
    const point=uid&&uid===r?.uid?r.point:null;
    // Break the line across failures/pauses, but not on duplicate scrapes.
    if(interrupted||!point)samples=gap(samples);
    if(point)samples=addPoint(samples,point);
    next.set(pod.name,{uid,samples,available:!!point&&samples.at(-1)?.time===point.time});
  }
  return next;
}

export type Palette={next:number;slots:Map<string,number>};
export function assignColors(previous:Palette,names:string[]):Palette{
  const slots=new Map<string,number>();let next=previous.next;
  for(const name of names)slots.set(name,previous.slots.get(name)??next++);
  return {slots,next};
}
// Golden-angle spacing makes neighboring cards visibly different. An ordinal
// in the card/legend also identifies the line without relying on color.
export const podHue=(slot:number)=>((172+slot*137.507764)%360).toFixed(3);

export type Signal='cpuMilli'|'memoryBytes';
export type Series={name:string;slot:number;samples:TelemetryPoint[]};
export function plotSeries(rows:Series[],signal:Signal){
  let start=Infinity,end=-Infinity,peak=0;
  for(const row of rows)for(const p of row.samples){
    start=Math.min(start,p.time);end=Math.max(end,p.time);peak=Math.max(peak,p[signal]??0);
  }
  const lines=rows.flatMap(row=>{
    let path='',joined=false;const dots:{x:number;y:number}[]=[];
    let last:{x:number;y:number}|null=null,run=0;
    const finish=()=>{if(run===1&&last)dots.push(last);run=0;joined=false;};
    for(const p of row.samples){
      const value=p[signal];if(value===null){finish();last=null;continue;}
      const x=end===start?150:+(4+292*(p.time-start)/(end-start)).toFixed(2);
      const y=+(94-88*value/(peak||1)).toFixed(2);
      path+=`${joined?'L':'M'}${x} ${y}`;joined=true;last={x,y};run++;
    }
    if(last)dots.push(last);
    return path?[{name:row.name,slot:row.slot,path,dots}]:[];
  });
  return {lines,peak,start,end};
}
