// @vitest-environment jsdom
import { cleanup,render,screen,waitFor } from '@testing-library/react';
import { afterEach,expect,it,vi } from 'vitest';
import { CommandWorkloadObservation } from '../src/CommandWorkloadObservation';
import { matchWorkload,workloadSubjects } from '../src/command-observations';
import type { Resource } from '../src/model';
import type { Result } from '../src/playground-data';
import type { DeployTarget } from '../src/rollout-demo';

vi.mock('../src/RolloutGraph',()=>({RolloutGraph:({target}:{target:DeployTarget})=><p>Following {target.kind} {target.uid}</p>}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
const cmd='kubectl run nginx-pod --image=nginx',time='2026-12-11T12:55:21.400Z';
const post={label:'POST /api/v1/namespaces/shop/pods',detail:'HTTP 201',status:'ok' as const,durationMs:47,at:time};
const result:Result={ok:true,simulated:false,output:'pod/nginx-pod created\n',steps:[post]};
const pod=(uid:string,created='2026-12-11T12:55:21Z'):Resource=>({id:'nginx',kind:'Pod',apiVersion:'v1',name:'nginx-pod',namespace:'shop',status:'Running',labels:{},manifest:{metadata:{uid,creationTimestamp:created}}});

it('matches only actual accepted resource writes and never treats dry-run, simulation, or remote output as creation',()=>{
  const refs=workloadSubjects(cmd,result,'shop');expect(refs).toHaveLength(1);
  expect(matchWorkload(refs[0],[pod('new')])?.uid).toBe('new');
  for(const birth of ['2025-01-01T10:00:00Z','2026-12-11T13:00:00Z','']){
    expect(matchWorkload(refs[0],[pod('namesake',birth)])).toBeUndefined();
  }
  for(const x of [result.output,result.output.replace('created','created (server dry run)')]){
    expect(workloadSubjects(cmd+' --dry-run=server',{...result,output:x},'shop')).toEqual([]);
  }
  expect(workloadSubjects(cmd,{...result,steps:[]},'shop')).toEqual([]);
  expect(workloadSubjects(cmd,{...result,ok:false},'shop')).toEqual([]);
  expect(workloadSubjects(cmd,{...result,simulated:true},'shop')).toEqual([]);
  expect(workloadSubjects(cmd,result,'wrong')).toEqual([]);
  expect(workloadSubjects('kubectl exec nginx-pod -- date',result,'shop')).toEqual([]);
});
it('can use an exact JSON UID without discovery, and handles named patch/scale responses',()=>{
  const output=JSON.stringify({apiVersion:'v1',kind:'Pod',metadata:{name:'nginx-pod',namespace:'shop',uid:'confirmed'}});
  const [ref]=workloadSubjects(cmd+' -o json',{...result,output},'shop');expect(matchWorkload(ref,[])?.uid).toBe('confirmed');
  const [scaled]=workloadSubjects('kubectl scale deployment/frontend --replicas=3',{...result,output:'deployment.apps/frontend scaled\n',
    steps:[{...post,label:'PATCH /apis/apps/v1/namespaces/shop/deployments/frontend/scale',detail:'HTTP 200'}]},'shop');
  expect(scaled).toMatchObject({kind:'Deployment',name:'frontend',created:false});
});
it('supports normal name and YAML output, and does not attach user-templated output',()=>{
  expect(workloadSubjects(cmd+' -o name',{...result,output:'pod/nginx-pod\n'},'shop')[0]?.name).toBe('nginx-pod');
  const yaml='apiVersion: v1\nkind: Pod\nmetadata:\n  name: nginx-pod\n  namespace: shop\n  uid: named-uid\n';
  expect(workloadSubjects(cmd+' -oyaml',{...result,output:yaml},'shop')[0]?.uid).toBe('named-uid');
  expect(workloadSubjects(cmd+' -o jsonpath=template',result,'shop')).toEqual([]);
});
it('can reopen an existing Pod from its actual named GET, never from a list or another target’s response',()=>{
  const command='kubectl get pod/nginx-pod',response={...result,output:'NAME    READY    STATUS\nnginx-pod 1/1 Running',
    steps:[{...post,label:'GET /api/v1/namespaces/shop/pods/nginx-pod',detail:'HTTP 200'}]};
  const [ref]=workloadSubjects(command,response,'shop');expect(ref.created).toBe(false);
  expect(matchWorkload(ref,[pod('existing','2026-11-01T10:00:00Z')])?.uid).toBe('existing');
  expect(matchWorkload(ref,[pod('later','2026-12-11T13:00:00Z')])).toBeUndefined();
  for(const cmd of ['kubectl get pods','kubectl get pod another'])expect(workloadSubjects(cmd,response,'shop')).toEqual([]);
});
it('resolves an accepted write without list/watch access, rejecting a pre-existing namesake',async()=>{
  const fetch=vi.fn().mockResolvedValue(new Response(JSON.stringify({kind:'Pod',namespace:'shop',name:'nginx-pod',uid:'old',creationTimestamp:'2025-01-01T10:00:00Z'})));
  vi.stubGlobal('fetch',fetch);
  const props={command:cmd,context:'local',namespace:'shop',result,pins:new WeakMap<Result,Map<string,DeployTarget>>()};
  render(<CommandWorkloadObservation {...props} resources={[]} renderObservation={v=><p>{v.note}</p>}/>);
  await waitFor(()=>expect(screen.getByText(/could not be matched to the write/)).toBeTruthy());
  expect(fetch).toHaveBeenCalledTimes(1);expect(screen.queryByText('Following Pod old')).toBeNull();
});
it('attaches after the scoped watch sees the object and retains the original UID across replacements and history navigation',()=>{
  const pins=new WeakMap<Result,Map<string,DeployTarget>>();
  const props={command:cmd,context:'local',namespace:'shop',result,pins};
  const view=render(<CommandWorkloadObservation {...props} resources={[]}/>);
  expect(screen.getByText(/Waiting for the namespace inventory/)).toBeTruthy();
  view.rerender(<CommandWorkloadObservation {...props} resources={[pod('original')]}/>);
  expect(screen.getByText('Following Pod original')).toBeTruthy();
  view.unmount();
  render(<CommandWorkloadObservation {...props} resources={[pod('replacement')]}/>);
  expect(screen.getByText('Following Pod original')).toBeTruthy();
});
