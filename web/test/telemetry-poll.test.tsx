// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Monitor } from '../src/Monitor';
import { makeIndex, type Resource } from '../src/model';

vi.mock('../src/TelemetryCharts',()=>({TelemetryCharts:(p:unknown)=><output data-testid="history">{JSON.stringify(p)}</output>}));
const resource=(kind:string):Resource=>({id:kind,name:'catalog',kind,namespace:'shop',apiVersion:kind==='Pod'?'v1':'apps/v1',
  status:'Ready',labels:{},manifest:{metadata:{uid:kind+'-uid'},spec:{replicas:2}}});
const nodes=[resource('Pod'),resource('Deployment')];
const props={context:'local',namespace:'shop',resources:nodes,index:makeIndex({nodes,edges:[],updatedAt:'',warnings:[]}),onSelect:vi.fn(),onFocus:vi.fn()};
const click=(s:string)=>fireEvent.click(screen.getByRole('button',{name:s,exact:true}));
const history=()=>JSON.parse(screen.getByTestId('history').textContent!);
const stamp=(n:number)=>new Date(1700000000000+n*1000).toISOString();
const sample=(at:number,source:number,uid='Deployment-uid')=>({uid,simulated:false,observedAt:stamp(at),metricAt:stamp(source),cpuMilli:15,memoryBytes:20000,
  measuredPods:1,podCount:2,pods:[{uid:'p',name:'pod-a',containers:['app']}],events:[{uid:'ev',count:at+1,type:'Warning',subject:'Pod/a',at:stamp(at),reason:'BackOff'}]});
function setup(){
  vi.useFakeTimers();vi.setSystemTime(new Date(stamp(0)));
  const pending:((r:Response)=>void)[]=[];
  const fetch=vi.fn((_url:string,_opts:RequestInit)=>new Promise<Response>(resolve=>pending.push(resolve)));
  vi.stubGlobal('fetch',fetch);
  const renderResult=render(<Monitor {...props}/>);
  return {fetch,renderResult,send:(i:number,v:unknown,status=200)=>act(async()=>pending[i](new Response(JSON.stringify(v),{status})))};
}
const advance=(ms:number)=>act(()=>{vi.advanceTimersByTime(ms);});
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.useRealTimers();});

it('polls the selected deployment independently of inventory, honoring cadence, deduplication, pause and cleanup',async()=>{
  const {fetch,send}=setup();
  fireEvent.click(screen.getByRole('tab',{name:'Deployments'}));click('Open live charts');
  expect(fetch.mock.calls[0][0]).toContain('kind=Deployment&name=catalog&uid=Deployment-uid');
  await send(0,sample(0,0));expect(history().samples).toHaveLength(1);
  advance(4999);expect(fetch).toHaveBeenCalledTimes(1);advance(1);await send(1,sample(5,0));
  expect(screen.getByText(/Waiting for a newer metrics sample/)).toBeTruthy();
  expect(history().samples).toHaveLength(1);expect(history().activity.at(-1).warning).toBe(5);
  fireEvent.change(screen.getByLabelText('Refresh interval'),{target:{value:'10000'}});
  await send(2,sample(5,0));advance(9999);expect(fetch).toHaveBeenCalledTimes(3);
  advance(1);await send(3,sample(15,15));expect(history().samples).toHaveLength(2);
  click('Pause sampling');advance(20000);expect(fetch).toHaveBeenCalledTimes(4);
  click('Resume sampling');await send(4,sample(35,35));
  expect(history().activity.at(-1).warning).toBeNull();
  advance(10000);fireEvent.click(screen.getByRole('tab',{name:'Pods'}));
  expect(fetch.mock.calls[5][1].signal?.aborted).toBe(true);
  await send(5,sample(45,45));expect(screen.queryByTestId('history')).toBeNull();
});

it('keeps logs opt-in and scoped to one owned container, with independent denial and recovery',async()=>{
  const {fetch,send}=setup();
  click('Open live charts');const pod=(n:number)=>sample(n,n,'Pod-uid');
  await send(0,pod(0));expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText('Log source'),{target:{value:'["p","app"]'}});
  await send(1,pod(0));expect(fetch.mock.calls[2][0]).toBe('/api/pod-logs?context=local&namespace=shop&name=pod-a&container=app');
  await send(2,{text:`${stamp(0)} initial\n`,truncated:false});
  advance(5000);await send(3,pod(5));await send(4,{text:`${stamp(0)} initial\n${stamp(5)} second\n`,truncated:false});
  expect(history().activity.at(-1).logs).toBe(1);
  advance(5000);await send(5,pod(10));await send(6,{error:'No logs permission.'},403);
  expect(screen.getByText(/Log read failed: No logs permission/)).toBeTruthy();
  expect(history().samples.at(-1).cpuMilli).toBe(15);expect(history().activity.at(-1).logs).toBeNull();
  advance(5000);await send(7,{...pod(15),pods:[]});
  expect(screen.getByText(/no longer visible/)).toBeTruthy();expect(fetch).toHaveBeenCalledTimes(8);
  click('Close live charts');advance(15000);expect(fetch).toHaveBeenCalledTimes(8);
});
