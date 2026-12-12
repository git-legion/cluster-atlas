import { object, text } from './model';
import type { ActivityPoint, TelemetryPoint } from './TelemetryCharts';

export type EventRecord = { uid: string; type: string; count: number; subject: string; at: string; reason: string };
export type PodTarget = { uid: string; name: string; containers: string[] };
export type Observation = {
  uid: string; simulated: boolean; observedAt: string; metricAt: string; metricSource:string;
  cpuMilli: number|null; memoryBytes: number|null; measuredPods: number; podCount: number;
  pods: PodTarget[]; events: EventRecord[]; metricsWarning: string; eventsWarning: string; podsWarning: string;
};
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const timeOK = (s: unknown): s is string => typeof s === 'string' && Number.isFinite(Date.parse(s));
export function parseObservation(value: unknown, uid: string): Observation {
  const d=object(value);
  if (typeof d.uid!=='string' || (uid && d.uid!==uid) || !timeOK(d.observedAt) ||
      typeof d.simulated!=='boolean' || !Array.isArray(d.events) || !Array.isArray(d.pods) ||
      ![d.cpuMilli,d.memoryBytes].every(n=>n===null||finite(n)) ||
      ![d.measuredPods,d.podCount].every(n=>Number.isSafeInteger(n)&&finite(n)) ||
      (d.cpuMilli!==null || d.memoryBytes!==null) && !timeOK(d.metricAt)) throw Error('Telemetry does not match the selected workload or sample.');
  const pods=d.pods.map(object).map(p=>{
    if (!text(p.uid)||!text(p.name)||!Array.isArray(p.containers)||!p.containers.every(n=>typeof n==='string')) throw Error('Invalid Pod target in telemetry.');
    return {uid:text(p.uid),name:text(p.name),containers:p.containers as string[]};
  });
  const events=d.events.map(object).map(e=>{
    if (!text(e.uid)||!finite(e.count)) throw Error('Invalid event in telemetry.');
    return {uid:text(e.uid),type:text(e.type),count:e.count,subject:text(e.subject),at:text(e.at),reason:text(e.reason)};
  });
  return {uid:d.uid,simulated:d.simulated,observedAt:d.observedAt,metricAt:text(d.metricAt),metricSource:text(d.metricSource),
    cpuMilli:d.cpuMilli as number|null,memoryBytes:d.memoryBytes as number|null,measuredPods:Number(d.measuredPods),podCount:Number(d.podCount),
    pods,events,metricsWarning:text(d.metricsWarning),eventsWarning:text(d.eventsWarning),podsWarning:text(d.podsWarning)};
}
// Ring buffers live only for this open workload. Duplicate scrapes replace a
// point at its source time; a new poll is not by itself a new measurement.
export const MAX_POINTS=120;
export function addPoint<T extends {time:number}>(points:T[],p:T):T[] {
  const last=points.at(-1);
  if(last && p.time===last.time) return [...points.slice(0,-1),p];
  if(last && p.time<last.time) return points;
  return [...points.slice(1-MAX_POINTS),p];
}
export function metricPoint(o:Observation):TelemetryPoint {
  const hasMetrics=o.cpuMilli!==null||o.memoryBytes!==null;
  return {time:Date.parse(hasMetrics?o.metricAt:o.observedAt),cpuMilli:o.cpuMilli,memoryBytes:o.memoryBytes};
}
export function eventCounts(previous:Map<string,number>|null,events:EventRecord[],partial=false):Pick<ActivityPoint,'normal'|'warning'> {
  if(!previous) return {normal:null,warning:null};
  let normal=0, warning=0;
  for(const e of events) {
    // On partial pages a previously unseen UID might simply have been off
    // the previous page. Only confirmed increases are useful lower bounds.
    if(partial&&!previous.has(e.uid))continue;
    const diff=Math.max(0,e.count-(previous.get(e.uid)??0));
    if(e.type==='Warning') warning+=diff;
    else if(e.type==='Normal') normal+=diff;
  }
  return {normal:partial&&!normal?null:normal,warning:partial&&!warning?null:warning};
}
export function logLines(s:string):string[] {
  if(!s) return [];
  return s.replace(/\n$/,'').split('\n').slice(-200);
}
// Timestamped Kubernetes tails overlap. Compare suffix/prefix, not a set:
// several identical lines (even with the same timestamp) count separately.
// Counts describe new *visible* lines; between polls the tail may have rotated.
export function addedLogs(prev:string[]|null,next:string[]):number|null {
  if(prev===null)return null;
  for(let n=Math.min(prev.length,next.length);n>0;n--) {
    if(prev[prev.length-n]!==next[0]) continue;
    if(next.slice(0,n).every((s,i)=>s===prev[prev.length-n+i]))return next.length-n;
  }
  if(prev.length&&next.length) {
    const before=Date.parse(prev.at(-1)!.split(' ',1)[0]), after=Date.parse(next[0].split(' ',1)[0]);
    if(!Number.isFinite(before)||!Number.isFinite(after)||after<=before)return null;
  }
  return next.length;
}
