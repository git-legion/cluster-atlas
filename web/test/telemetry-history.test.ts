import { describe, it, expect } from 'vitest';
import { addPoint, addedLogs, eventCounts, logLines, MAX_POINTS, parseObservation, metricPoint, type EventRecord } from '../src/telemetry-history';

const now='2026-12-10T12:15:00Z', old='2026-12-10T12:14:45Z';
const fixture={uid:'one',observedAt:now,metricAt:old,cpuMilli:0,memoryBytes:1048576,measuredPods:1,podCount:2,pods:[],events:[],simulated:false};
describe('telemetry observations',()=>{
  it('uses the source timestamp and keeps real zero distinct from no data',()=>{
    expect(metricPoint(parseObservation(fixture,'one'))).toEqual({time:Date.parse(old),cpuMilli:0,memoryBytes:1048576});
    expect(metricPoint(parseObservation({...fixture,metricAt:'',cpuMilli:null,memoryBytes:null},'one'))).toEqual({time:Date.parse(now),cpuMilli:null,memoryBytes:null});
    expect(()=>parseObservation(fixture,'recreated')).toThrow();
    expect(()=>parseObservation({...fixture,metricAt:''},'one')).toThrow();
  });
  it('caps point history, coalesces repeats, and ignores older scrapes',()=>{
    let points:{time:number,v:number}[]=[];
    for(let i=0;i<MAX_POINTS+40;i++)points=addPoint(points,{time:i,v:1});
    expect(points).toHaveLength(MAX_POINTS);expect(points[0].time).toBe(40);
    const last=points.at(-1)!;
    expect(addPoint(points,{...last,v:2})).toHaveLength(MAX_POINTS);
    expect(addPoint(points,{...last,v:2}).at(-1)?.v).toBe(2);
    expect(addPoint(points,{time:20,v:8})).toEqual(points);
  });
  it('charts event occurrences, not the number of items in the event list',()=>{
    const ev=(uid:string,count:number,type:string):EventRecord=>({uid,count,type,reason:'',subject:'',at:now});
    const events=[ev('a',8,'Normal'),ev('b',2,'Warning'),ev('c',1,'Normal')];
    expect(eventCounts(null,events)).toEqual({normal:null,warning:null});
    expect(eventCounts(new Map([['a',7],['b',5]]),events)).toEqual({normal:2,warning:0});
    expect(eventCounts(new Map([['a',7],['b',5]]),events,true)).toEqual({normal:1,warning:null});
  });
  it('does not re-count a repeated tail, even when text is repeated',()=>{
    const base=logLines(`${old} x\n${now} x\n${now} x\n`);
    expect(addedLogs(null,base)).toBeNull();
    expect(addedLogs(base,base)).toBe(0);
    expect(addedLogs(base,base.slice(1).concat(`${now} w`))).toBe(1);
    expect(addedLogs(base,[`${old} older`])).toBeNull();
    expect(addedLogs([],base)).toBe(3);
    expect(addedLogs(base,['2026-12-10T12:15:05Z new'])).toBe(1);
  });
});
