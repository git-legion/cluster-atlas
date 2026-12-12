// @vitest-environment jsdom
import { act,cleanup,fireEvent,render,screen,within } from '@testing-library/react';
import { afterEach,expect,it,vi } from 'vitest';
import { NamespacePodBoard } from '../src/NamespacePodBoard';
import type { Resource } from '../src/model';

vi.mock('../src/PodCardLogs',()=>({PodCardLogs:({pod,uid,enabled,suspended}:{pod:Resource;uid:string;enabled:boolean;suspended:boolean})=><pre data-uid={uid}>{enabled&&!suspended?'Following':'Paused'} logs for {pod.name}</pre>}));
function pod(name:string,namespace='shop',uid=name):Resource{return {id:name,kind:'Pod',apiVersion:'v1',name,namespace,status:'Running',labels:{},manifest:{metadata:{uid},spec:{containers:[{name:'app'}]}}};}
const pods=Array.from({length:9},(_,i)=>pod(`web-${i}`)),at='2026-03-26T14:00:00Z';
const props={context:'local',namespace:'shop',partial:false,resources:[...pods,pod('wrong','staging'),{...pod('service'),kind:'Service'}]};
const payload={namespace:'shop',observedAt:at,source:'Kubelet statistics',simulated:false,pods:pods.map((p,i)=>({name:p.name,uid:p.name,metricAt:at,cpuMilli:10+i,memoryBytes:2**20*(i+1)}))};
const setup=()=>{
  vi.useFakeTimers();const replies:((v:Response)=>void)[]=[];
  const fetch=vi.fn((_url:string,_init:RequestInit)=>new Promise<Response>(resolve=>replies.push(resolve)));
  vi.stubGlobal('fetch',fetch);
  const view=render(<NamespacePodBoard {...props}/>);
  return {fetch,view,reply:(i:number,v:unknown,status=200)=>act(async()=>replies[i](new Response(JSON.stringify(v),{status})))};
};
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.useRealTimers();});
it('plots the full namespace with one poll, pages only the cards, and retains per-Pod colors and samples on filter',async()=>{
  const {fetch,reply}=setup();expect(fetch.mock.calls.map(c=>c[0])).toEqual(['/api/namespace-metrics?context=local&namespace=shop']);
  await reply(0,payload);
  const cpu=screen.getByRole('region',{name:'CPU across Pods'}),ram=screen.getByRole('region',{name:'Memory across Pods'});
  expect(cpu.querySelectorAll('[data-series]')).toHaveLength(9);expect(ram.querySelectorAll('[data-series]')).toHaveLength(9);
  expect(screen.getAllByRole('article')).toHaveLength(6);
  expect(screen.queryByText('wrong')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Next Pod cards'}));
  const card=screen.getByRole('article',{name:'Pod web-8'}),tone=card.getAttribute('style');
  expect(screen.getAllByRole('article')).toHaveLength(3);expect(within(card).getByText('Following logs for web-8')).toBeTruthy();
  expect(within(card).getByRole('slider',{name:'Inspect CPU usage'}).getAttribute('aria-valuetext')).toContain('18 mCPU');
  fireEvent.change(screen.getByLabelText('Filter Pod cards'),{target:{value:'web-8'}});
  expect(screen.getAllByRole('article')).toHaveLength(1);expect(screen.getByRole('article').getAttribute('style')).toBe(tone);
  expect(cpu.querySelectorAll('[data-series]')).toHaveLength(9);expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button',{name:/Show color legend/}));
  fireEvent.click(screen.getByRole('button',{name:/#9 web-8/}));
  expect(cpu.querySelector('[data-series="web-0"]')?.getAttribute('opacity')).toBe('0.12');
});
it('honors cadence and pause; stale or denied reads do not become measurements in another scope',async()=>{
  const {fetch,view,reply}=setup();await reply(0,payload);
  fireEvent.change(screen.getByLabelText('Refresh interval'),{target:{value:'10000'}});await reply(1,payload);
  act(()=>{vi.advanceTimersByTime(9999)});expect(fetch).toHaveBeenCalledTimes(2);
  act(()=>{vi.advanceTimersByTime(1)});expect(fetch).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByRole('button',{name:'Pause updates'}));
  expect(fetch.mock.calls[2][1].signal?.aborted).toBe(true);
  expect(screen.getAllByText(/Paused logs for/)).toHaveLength(6);
  act(()=>{vi.advanceTimersByTime(30000)});expect(fetch).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByRole('button',{name:'Resume updates'}));
  await reply(3,{error:'metrics forbidden'},403);
  expect(screen.getByText('metrics forbidden')).toBeTruthy();
  view.rerender(<NamespacePodBoard {...props} namespace="staging" partial/>);
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(screen.queryByText('metrics forbidden')).toBeNull();
  await reply(2,payload);
  expect(screen.queryByRole('slider')).toBeNull();
  expect(fetch.mock.calls.at(-1)?.[0]).toContain('namespace=staging');
  view.rerender(<NamespacePodBoard {...props} namespace="empty"/>);
  expect(screen.getByText('No Pods visible in this namespace.')).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(5);
});
