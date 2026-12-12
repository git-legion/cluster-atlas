import { describe,expect,it } from 'vitest';
import { assignColors, parseBatch, plotSeries, podHue, updateHistories } from '../src/pod-board-data';
import type { Resource } from '../src/model';

const pod=(name:string,uid=name):Resource=>({id:name,name,kind:'Pod',apiVersion:'v1',namespace:'shop',status:'Running',manifest:{metadata:{uid}},labels:{}});
const at='2026-03-24T05:30:10Z', t=Date.parse(at);
const read=(name:string,cpuMilli:number,uid=name)=>({name,uid,cpuMilli,memoryBytes:16*2**20,metricAt:at});
const payload={namespace:'shop',observedAt:at,source:'Metrics Server',simulated:false,pods:[read('a',12),read('b',22)]};
const batch=parseBatch(payload,'shop',false);

describe('namespace Pod board',()=>{
  it('pins values to the namespace, UID and metric timestamp; deduplicates scrapes',()=>{
    const inventory=[pod('b'),pod('a'),pod('c')],first=updateHistories(new Map(),inventory,batch,false,false);
    expect(first.get('b')?.samples).toEqual([{time:t,cpuMilli:22,memoryBytes:16*2**20}]);
    expect(first.get('c')).toMatchObject({available:false,samples:[]});
    expect(updateHistories(first,inventory,batch,false,false).get('b')?.samples).toHaveLength(1);
    expect(updateHistories(first,[pod('b','replaced')],batch,false,false)).toEqual(new Map([['b',{uid:'replaced',available:false,samples:[]}]]));
    expect(()=>parseBatch(payload,'other',false)).toThrow('namespace');
    expect(()=>parseBatch(payload,'shop',true)).toThrow('namespace');
    for (const p of [[read('a',1),read('a',2)],[read('a',NaN)],[{...read('a',2),metricAt:'never'}]]){
      expect(()=>parseBatch({...payload,pods:p},'shop',false)).toThrow();
    }
  });
  it('pins demo fixtures without an inventory UID, but never substitutes by name in a live context',()=>{
    const list=[pod('a','')];
    expect(updateHistories(new Map(),list,batch,false,false).get('a')?.available).toBe(false);
    expect(updateHistories(new Map(),list,parseBatch({...payload,simulated:true},'shop',true),true,false).get('a')?.uid).toBe('a');
  });
  it('breaks lines across missing observations and resumes on actual metric time',()=>{
    const a=pod('a'),first=updateHistories(new Map(),[a],batch,false,false);
    const stale=updateHistories(first,[a],null,false,false);
    expect(stale.get('a')?.available).toBe(false);
    const again=parseBatch({...payload,pods:[{...read('a',18),metricAt:new Date(t+5000).toISOString()}]},'shop',false);
    const samples=updateHistories(stale,[a],again,false,false).get('a')!.samples;
    expect(samples.map(s=>s.cpuMilli)).toEqual([12,null,18]);
    const plot=plotSeries([{name:'a',slot:0,samples},{name:'b',slot:1,samples:[{time:t,cpuMilli:36,memoryBytes:0}]}],'cpuMilli');
    expect(plot.peak).toBe(36);expect(plot.start).toBe(t);expect(plot.end).toBe(t+5000);
    expect(plot.lines[0].path).not.toContain('L');expect(plot.lines[0].dots).toHaveLength(2);
  });
  it('gives each Pod a distinct color and keeps it when others are added, deleted or reordered',()=>{
    const palette=assignColors({next:0,slots:new Map()},Array.from({length:340},(_,i)=>`pod-${i}`));
    expect(new Set([...palette.slots.values()].map(podHue)).size).toBe(340);
    const changed=assignColors(palette,['new-first','pod-199','pod-2']);
    expect(changed.slots.get('pod-199')).toBe(199);
    expect(changed.slots.get('new-first')).toBe(340);expect(changed.slots.size).toBe(3);
  });
});
