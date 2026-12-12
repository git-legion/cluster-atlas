// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useContexts, useSnapshot } from '../src/live';
import { DEMO } from '../src/model';

class MockStream extends EventTarget {
  static instances:MockStream[]=[];
  onopen:(()=>void)|null=null;
  onerror:(()=>void)|null=null;
  close=vi.fn();
  constructor(public url:string){super(); MockStream.instances.push(this);}
  emit(event:string,data:unknown){this.dispatchEvent(new MessageEvent(event,{data:JSON.stringify(data)}));}
}
const json=(value:unknown)=>new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
const data=(updatedAt:string)=>({nodes:[],edges:[],warnings:[],updatedAt});
afterEach(()=>{cleanup();vi.unstubAllGlobals();MockStream.instances=[];});
it('opens SSE only after the initial snapshot and isolates stale read/stream callbacks',async()=>{
  const queue:((v:Response)=>void)[]=[];
  const fetch=vi.fn(()=>new Promise<Response>(resolve=>queue.push(resolve)));
  vi.stubGlobal('fetch',fetch);vi.stubGlobal('EventSource',MockStream);
  const hook=renderHook(({context,ns})=>useSnapshot(context,ns),{initialProps:{context:DEMO,ns:''}});
  expect(MockStream.instances).toHaveLength(0);
  hook.rerender({context:'ctx/?',ns:'private'});
  await act(async()=>queue[1](json(data('new'))));
  await waitFor(()=>expect(hook.result.current.snapshot?.updatedAt).toBe('new'));
  expect(MockStream.instances[0].url).toBe('/api/stream?context=ctx%2F%3F&namespace=private');
  await act(async()=>queue[0](json(data('stale'))));
  expect(hook.result.current.snapshot?.updatedAt).toBe('new');
  expect(MockStream.instances).toHaveLength(1);
  const prev=MockStream.instances[0];
  act(()=>prev.emit('warning',{message:'RBAC restricted'}));
  expect(hook.result.current.warnings).toEqual(['RBAC restricted']);
  act(()=>prev.emit('snapshot',data('live update')));
  expect(hook.result.current.snapshot?.updatedAt).toBe('live update');
  hook.rerender({context:DEMO,ns:''});
  expect(prev.close).toHaveBeenCalledOnce();
  act(()=>prev.emit('snapshot',data('stale event')));
  expect(hook.result.current.snapshot).toBeNull();
  await act(async()=>queue[2](json(data('demo'))));
  await waitFor(()=>expect(hook.result.current.snapshot?.updatedAt).toBe('demo'));
  hook.unmount();
  expect(MockStream.instances[1].close).toHaveBeenCalledOnce();
});
it('lists contexts without reading any cluster',async()=>{
  const fetch=vi.fn().mockResolvedValue(json({contexts:['private',DEMO,'private'],demo:DEMO}));
  vi.stubGlobal('fetch',fetch);
  const hook=renderHook(()=>useContexts());
  await waitFor(()=>expect(hook.result.current.contexts).toEqual(['private']));
  expect(fetch.mock.calls.map(c=>c[0])).toEqual(['/api/contexts']);
});
it('re-discovers added and removed kubeconfig contexts on focus and while the page stays open',async()=>{
  vi.useFakeTimers();
  try{
    const fetch=vi.fn().mockResolvedValueOnce(json({contexts:['first']})).mockResolvedValueOnce(json({contexts:['first','remote']})).mockResolvedValueOnce(json({contexts:['remote']}));
    vi.stubGlobal('fetch',fetch);
    const hook=renderHook(()=>useContexts());
    await act(async()=>{});
    expect(hook.result.current.contexts).toEqual(['first']);
    await act(async()=>{window.dispatchEvent(new Event('focus'));});
    expect(hook.result.current.contexts).toEqual(['first','remote']);
    await act(async()=>{await vi.advanceTimersByTimeAsync(10000);});
    expect(hook.result.current.contexts).toEqual(['remote']);
    hook.unmount();
    await vi.advanceTimersByTimeAsync(20000);
    expect(fetch).toHaveBeenCalledTimes(3);
  }finally{vi.useRealTimers();}
});
