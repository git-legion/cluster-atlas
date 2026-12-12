// @vitest-environment jsdom
import {act,cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {DeployWorkspace} from '../src/DeployWorkspace';
import {example} from '../src/deploy-manifests';

vi.mock('../src/RolloutGraph',()=>({RolloutGraph:({target}:{target:{uid:string}})=><div>Graph UID: {target.uid}</div>}));
const props={context:'local',namespace:'shop',namespaces:['shop'],resources:[]};
afterEach(()=>{cleanup();sessionStorage.clear();vi.unstubAllGlobals();});
const ok=(name:string,kind:string,uid:string)=>new Response(JSON.stringify({kind,name,uid,namespace:'shop',simulated:false}),{status:201});
const paste=(v:string)=>fireEvent.change(screen.getByRole('textbox',{name:/Manifest YAML/}),{target:{value:v}});
const deploy=()=>screen.getByRole<HTMLButtonElement>('button',{name:/Deploy workloads/});
const change=(label:string,value:string)=>fireEvent.change(screen.getByLabelText(label),{target:{value}});
const preview=()=>within(screen.getByRole('list',{name:'Manifest destinations'})).getAllByRole('listitem');
function mockCreate(){
  const fetch=vi.fn(async(_url:string,init:RequestInit)=>{
    const {namespace,resource}=JSON.parse(init.body as string);
    return new Response(JSON.stringify({namespace,kind:resource.kind,name:resource.metadata.name,uid:namespace+'/'+resource.metadata.name,simulated:false}),{status:201});
  });
  vi.stubGlobal('fetch',fetch);
  return fetch;
}

it('uploads both documents in 08-frontend.yaml and posts employee-app for each without tracking the Service as a workload',async()=>{
  const fetch=mockCreate();
  render(<DeployWorkspace {...props} namespace="default" namespaces={['default']}/>);
  const yaml=(example('Deployment','employee-app')+'---\n'+example('Service','employee-app')).replaceAll('atlas-deployment','frontend').replace('atlas-service','frontend');
  const file=Object.assign(new File([yaml],'08-frontend.yaml'),{text:async()=>yaml});
  fireEvent.change(screen.getByLabelText('Upload workload manifests'),{target:{files:[file]}});
  await screen.findByText('08-frontend.yaml');
  expect(preview()[0].textContent).toContain('employee-app/frontend');
  expect(within(preview()[0]).getByText('Namespace from YAML')).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>('Fallback namespace').value).toBe('default');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Deploy resources (2)'}));
  await waitFor(()=>expect(screen.getAllByText('Created')).toHaveLength(2));
  expect(fetch).toHaveBeenCalledTimes(2);
  const [url,init]=fetch.mock.calls[0];
  expect([url,init.method]).toEqual(['/api/deploy','POST']);
  expect(JSON.parse(init.body as string)).toMatchObject({
    context:'local',namespace:'employee-app',resource:{kind:'Deployment',metadata:{name:'frontend',namespace:'employee-app'}},
  });
  expect(JSON.parse(fetch.mock.calls[1][1].body as string)).toMatchObject({context:'local',namespace:'employee-app',resource:{kind:'Service',metadata:{name:'frontend',namespace:'employee-app'},spec:{ports:[{port:80,targetPort:80}]}}});
  expect(screen.getByText('Graph UID: employee-app/frontend')).toBeTruthy();
  expect(screen.getByLabelText('Tracked workload').textContent).not.toContain('Service');
});

it('can create only the missing Service when a Deployment with the same name already exists',async()=>{
  const fetch=mockCreate(), yaml=(example('Service','shop')+'---\n'+example('Deployment','shop')).replaceAll('atlas-service','frontend').replaceAll('atlas-deployment','frontend');
  render(<DeployWorkspace {...props} resources={[{id:'one',apiVersion:'apps/v1',kind:'Deployment',name:'frontend',namespace:'shop',manifest:{metadata:{uid:'old'}},status:'Ready',labels:{}}]}/>);
  paste(yaml);
  expect(within(preview()[1]).getByText('Already exists in cluster')).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox',{name:/Skip resources/}));
  fireEvent.click(screen.getByRole('button',{name:'Deploy resources (1)'}));
  await screen.findByText('Created');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetch.mock.calls[0][1].body as string).resource.kind).toBe('Service');
  expect(screen.queryByText(/Graph UID:/)).toBeNull();
  expect(sessionStorage.getItem('cluster-atlas.deploy.recent.v1:local')).toBeNull();
});

it('previews mixed destinations, blocks the whole batch when one is missing, and applies a manual fallback only to that document',async()=>{
  const fetch=mockCreate();
  render(<DeployWorkspace {...props} namespace=""/>);
  expect(deploy().disabled).toBe(true);
  const docs=[example('Pod','red'),example('Pod','blue'),example('Pod','')].join('\n---\n');
  paste(docs);
  expect(screen.getByRole('alert').textContent).toMatch(/Document 3:.*fallback namespace/);
  expect(preview().map(row=>row.textContent)).toEqual([
    expect.stringContaining('red/atlas-podNamespace from YAML'),expect.stringContaining('blue/atlas-podNamespace from YAML'),
    expect.stringContaining('Namespace missing'),
  ]);
  fireEvent.click(deploy());
  change('Fallback namespace','third');
  expect(preview()[2].textContent).toContain('third/atlas-podNamespace from fallback');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox',{name:/Manifest YAML/}).value).toBe(docs);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(deploy());
  await waitFor(()=>expect(screen.getAllByText('Created')).toHaveLength(3));
  expect(fetch.mock.calls.map(([,init])=>{
    const body=JSON.parse(init.body as string);
    return [body.namespace,body.resource.metadata.namespace];
  })).toEqual([['red','red'],['blue','blue'],['third','third']]);
});

it('restricts a batch only by opt-in and restores its YAML destinations and previous fallback when switched back',()=>{
  const fetch=mockCreate();
  render(<DeployWorkspace {...props} namespace="default"/>);
  const docs=example('Pod','')+'---\n'+example('Deployment','employee-app');
  paste(docs);
  change('Fallback namespace','custom');
  change('Namespace policy','single');
  expect(screen.getByLabelText<HTMLInputElement>('Required namespace').value).toBe('custom');
  expect(screen.getByRole('alert').textContent).toMatch(/Document 2:.*employee-app.*custom.*Use YAML namespaces/);
  expect(preview()[1].textContent).toContain('employee-app/atlas-deploymentNamespace from YAML');
  expect(deploy().disabled).toBe(true);
  fireEvent.click(deploy());
  change('Required namespace','');
  expect(deploy().disabled).toBe(true);
  change('Required namespace','employee-app');
  expect(deploy().disabled).toBe(false);
  expect(preview()[0].textContent).toContain('employee-app/atlas-podNamespace from fallback');
  change('Namespace policy','yaml');
  expect(screen.getByLabelText<HTMLInputElement>('Fallback namespace').value).toBe('custom');
  expect(preview()[0].textContent).toContain('custom/atlas-podNamespace from fallback');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox',{name:/Manifest YAML/}).value).toBe(docs);
  expect(fetch).not.toHaveBeenCalled();
});

it('resolves dropped YAML and JSON files together without submitting either',async()=>{
  const fetch=mockCreate();
  render(<DeployWorkspace {...props} namespace="default"/>);
  const pod=JSON.stringify({apiVersion:'v1',kind:'Pod',metadata:{name:'without-ns'},spec:{containers:[{name:'web',image:'nginx'}]}});
  const files=[{name:'explicit.yaml',text:async()=>example('Pod','employee-app')},{name:'fallback.json',text:async()=>pod}];
  fireEvent.drop(screen.getByText('Drop YAML files here'),{dataTransfer:{files:files.map(f=>({...f,size:128}))}});
  await screen.findByText('explicit.yaml, fallback.json');
  expect(preview()[0].textContent).toContain('employee-app/atlas-podNamespace from YAML');
  expect(preview()[1].textContent).toContain('default/without-nsNamespace from fallback');
  expect(deploy().disabled).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it('leaves live examples unscoped until a workspace or manual fallback is available',()=>{
  const fetch=mockCreate();
  const view=render(<DeployWorkspace {...props} namespace=""/>);
  fireEvent.click(screen.getByRole('button',{name:'Load example'}));
  expect(preview()[0].textContent).toContain('Namespace missing');
  expect(deploy().disabled).toBe(true);
  view.rerender(<DeployWorkspace {...props} namespace="workspace-ns"/>);
  expect(preview()[0].textContent).toContain('workspace-ns/atlas-deploymentNamespace from fallback');
  expect(deploy().disabled).toBe(false);
  change('Fallback namespace','');
  expect(deploy().disabled).toBe(true);
  paste('');
  expect(screen.queryByRole('list',{name:'Manifest destinations'})).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(deploy().disabled).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

it('only creates on explicit submission, stops on a conflict, and does not recreate a confirmed item',async()=>{
  const fetch=vi.fn().mockResolvedValueOnce(ok('atlas-pod','Pod','uid1'))
    .mockResolvedValueOnce(new Response(JSON.stringify({error:'Already exists'}),{status:409}))
    .mockResolvedValueOnce(ok('second','Deployment','uid2'))
    .mockResolvedValueOnce(ok('atlas-statefulset','StatefulSet','uid3'));
  vi.stubGlobal('fetch',fetch);
  render(<DeployWorkspace {...props}/>);
  const yaml=['Pod','Deployment','StatefulSet'].map(k=>example(k as 'Pod'|'Deployment'|'StatefulSet','shop')).join('\n---\n');
  paste(yaml);expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Deploy workloads (3)'}));
  await screen.findByText(/Already exists/);
  expect(fetch).toHaveBeenCalledTimes(2);expect(screen.getByText('Graph UID: uid1')).toBeTruthy();
  const init=fetch.mock.calls[0][1];expect(init.headers['X-Atlas-Action']).toBe('deploy');
  expect(JSON.parse(init.body)).toMatchObject({context:'local',namespace:'shop',resource:{kind:'Pod',spec:{containers:[{image:'nginx:stable-alpine'}]}}});
  paste(yaml.replace('name: atlas-deployment','name: second'));
  fireEvent.click(screen.getByRole('button',{name:'Deploy workloads (2)'}));
  await waitFor(()=>expect(screen.getByRole('button',{name:'Deploy workloads'}).hasAttribute('disabled')).toBe(true));
  expect(fetch.mock.calls.map(c=>JSON.parse(c[1].body).resource.kind)).toEqual(['Pod','Deployment','Deployment','StatefulSet']);
  expect(sessionStorage.getItem('cluster-atlas.deploy.recent.v1:local')).not.toContain('stable-alpine');
});
it('leaving the page stops the remaining documents but remembers a confirmed in-flight create',async()=>{
  let resolve!:(r:Response)=>void;const fetch=vi.fn(()=>new Promise<Response>(r=>{resolve=r;}));vi.stubGlobal('fetch',fetch);
  const component=render(<DeployWorkspace {...props}/>);
  paste(example('Pod','shop')+'---\n'+example('Deployment','shop'));
  fireEvent.click(screen.getByRole('button',{name:'Deploy workloads (2)'}));component.unmount();
  await act(async()=>resolve(ok('atlas-pod','Pod','uid1')));
  expect(fetch).toHaveBeenCalledTimes(1);render(<DeployWorkspace {...props}/>);
  expect(screen.getByText('Graph UID: uid1')).toBeTruthy();
});
