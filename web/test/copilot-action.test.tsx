// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CopilotActionCard, manualSteps, type CopilotActionPlan, type CopilotActionStatus } from '../src/CopilotActionCard';

const pod: CopilotActionPlan = {id:'plan-123',operation:'delete',apiVersion:'v1',kind:'Pod',resource:'pods',name:'nginx-pod',context:'kind-dev',namespace:'default',demo:false};
function Card({plan=pod}:{plan?:CopilotActionPlan}){
  const [status,setStatus]=useState<CopilotActionStatus>();
  return <CopilotActionCard plan={plan} status={status} onStatus={setStatus}/>;
}
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('offers scoped manual commands before click and confirms only an opaque plan, without provider credentials',async()=>{
  const fetch=vi.fn().mockResolvedValue(Response.json({demo:false,message:'Kubernetes accepted the delete request.'}));
  vi.stubGlobal('fetch',fetch);
  render(<Card/>);
  expect(screen.getByText('kubectl --context=kind-dev --namespace=default delete pods/nginx-pod')).toBeTruthy();
  expect(screen.getByText(/get pods\/nginx-pod -o yaml/)).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Run with agent'}));
  await screen.findByText('Kubernetes accepted the delete request.');
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url,init]=fetch.mock.calls[0];
  expect(url).toBe('/api/ai/action');
  expect(init.headers).toEqual({'Content-Type':'application/json','X-Atlas-Action':'ai-action'});
  expect(JSON.parse(init.body)).toEqual({id:'plan-123',namespace:'default',context:'kind-dev'});
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Finished'}).disabled).toBe(true);
});
it.each([
  ['HTTP conflict',()=>Response.json({error:'Object changed.'},{status:409}),'Object changed.'],
  ['lost response',()=>{throw new Error('offline');},'The outcome could not be confirmed.'],
  ['wrong response mode',()=>Response.json({demo:true,message:'success'}),'The outcome could not be confirmed.'],
] as const)('never rearms a submitted action after %s',async(_name,response,match)=>{
  const fetch=vi.fn(response);
  vi.stubGlobal('fetch',fetch);
  render(<Card/>);
  fireEvent.click(screen.getByRole('button',{name:'Run with agent'}));
  expect((await screen.findByRole('alert')).textContent).toContain(match);
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Plan closed'}).disabled).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('renders lossless payload text and does not embed untrusted JSON in the shell command',()=>{
  const plan: CopilotActionPlan={...pod,context:"lab's $(test)",operation:'patch',patch:{},payloadText:'{"spec":{"count":9007199254740993}}'};
  render(<Card plan={plan}/>);
  expect(screen.getByText(plan.payloadText!)).toBeTruthy();
  expect(manualSteps(plan).command).toBe("kubectl --context='lab'\\''s $(test)' --namespace=default patch pods/nginx-pod --type=merge --patch-file=patch.json");
  expect(manualSteps({...pod,demo:true,operation:'create'}).command).toBe("kubectl --context='<your-context>' --namespace=default create -f manifest.json");
});
