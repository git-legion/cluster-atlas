// Drives the deployed UI, with ALL Kubernetes/API traffic replaced by an
// in-browser fixture. In particular, no Pod is created on a real cluster.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const browser=await chromium.launch({...(process.env.BROWSER_PATH?{executablePath:process.env.BROWSER_PATH}:{channel:'chrome'}),headless:true});
try{
  const page=await browser.newPage(),errors=[],reads=[],sockets=[],inputs=[],unexpected=[];
  page.on('pageerror',err=>errors.push(err.message));
  const name='nginx-pod-1',namespace='shop',uid='uid-of-created-pod',context='fixture-cluster',time='2026-12-11T12:34:56.450Z';
  const ns={name:namespace,kind:'Namespace',id:'core/Namespace//shop',apiVersion:'v1',namespace:'',status:'Active',labels:{},manifest:{metadata:{name:namespace}}};
  let submitCount=0,identities=0,phase=0,release;
  const gate=new Promise(r=>release=r);
  await page.addInitScript(()=>{window.EventSource=undefined;});
  await page.routeWebSocket('**/api/playground/terminal?**',ws=>{
    sockets.push(Object.fromEntries(new URL(ws.url()).searchParams));
    ws.onMessage(raw=>{const frame=JSON.parse(raw.toString());if(frame.type==='input')inputs.push(frame.data);});
    ws.send(JSON.stringify({type:'ready'}));
  });
  await page.route('**/api/**',async route=>{
    const r=route.request(),u=new URL(r.url());
    switch(u.pathname){
      case '/api/contexts':return route.fulfill({json:{demo:'__demo__',contexts:[context]}});
      case '/api/snapshot':return route.fulfill({json:{nodes:[ns],edges:[],warnings:[],updatedAt:time}});
      case '/api/playground/command':{
        const req=r.postDataJSON();assert.equal(req.command,`kubectl run ${name} --image=nginx`);
        assert.equal(req.namespace,namespace);assert.equal(req.context,context);submitCount++;
        await gate;
        const steps=[{label:'kubectl process started',detail:'Process started.',status:'ok',at:time},
          {label:'POST /api/v1/namespaces/shop/pods',detail:'HTTP 201',status:'ok',durationMs:23,at:time}];
        const output=`pod/${name} created\n`;
        const frames=[...steps.map(step=>({type:'step',step})),{type:'output',stream:'stdout',text:output},
          {type:'result',result:{ok:true,simulated:false,output,steps,exitCode:0}}];
        return route.fulfill({contentType:'application/x-ndjson',body:frames.map(f=>JSON.stringify(f)+'\n').join('')});
      }
      case '/api/workload-identity':
        identities++;assert.deepEqual(Object.fromEntries(u.searchParams),{kind:'Pod',context,namespace,name});
        return route.fulfill({json:{kind:'Pod',name,uid,namespace,creationTimestamp:'2026-12-11T12:34:56Z'}});
      case '/api/rollout':
        reads.push(Object.fromEntries(u.searchParams));
        return route.fulfill({json:{kind:'Pod',name,uid,namespace,observedAt:time,desired:1,ready:phase===2?1:0,phase:phase===2?'Running':'Pending',
          pods:[{name,uid,phase:phase===2?'Running':'Pending',nodeName:phase?'fixture-worker-2':'',ready:phase===2,containers:['nginx'],runningContainers:phase===2?['nginx']:[]}],
          events:(phase===0?[]:phase===1?['Scheduled','Pulling']:['Scheduled','Pulling','Pulled','Created','Started']).map((reason,i)=>({
            uid:'event-'+i,at:new Date(Date.parse(time)+i*1000).toISOString(),reason,subject:`Pod/${name}`,type:'Normal',count:1}))}});
      default:unexpected.push(u.pathname);return route.abort();
    }
  });
  const url=new URL(process.env.ATLAS_URL||'http://127.0.0.1:8080');url.searchParams.set('view','playground');
  await page.goto(url.href);await page.getByLabel('Kubernetes context').selectOption(context);
  const commands=page.getByRole('region',{name:'Kubernetes commands'});
  await commands.getByLabel('Kubernetes command',{exact:true}).fill(`kubectl run ${name} --image=nginx`);
  assert.equal(submitCount,0);await commands.getByRole('button',{name:'Run',exact:true}).click();
  const guide=commands.getByRole('region',{name:'Kubernetes protocol walkthrough'}),path=commands.getByRole('group',{name:'Observed client to cluster route'});
  await guide.getByRole('button',{name:'Live run',exact:true,pressed:true}).waitFor();
  assert.equal(identities,0);release();
  const follow=guide.getByRole('region',{name:'Related workload observations'});
  await follow.getByText('Pending',{exact:false}).filter({visible:true}).first().waitFor();
  phase=1;
  await page.waitForFunction(()=>document.querySelector('[aria-label="Kubernetes protocol walkthrough"]')?.innerText.includes('fixture-worker-2'));
  assert.match(await follow.innerText(),/Pulling/);
  assert.equal(sockets.length,0);
  phase=2;const open=follow.getByRole('button',{name:`Open terminal for ${name}`,exact:true});
  await page.waitForFunction(()=>document.querySelector('[aria-label="Kubernetes protocol walkthrough"]')?.innerText.includes('Started'));
  await open.click();
  const shell=follow.getByRole('region',{name:'In-Pod terminal'});
  await shell.getByText('Connected to container',{exact:true}).waitFor();
  await shell.getByRole('textbox',{name:/Terminal input/}).press('x');
  await shell.getByRole('button',{name:'Disconnect',exact:true}).click();
  assert.deepEqual(sockets,[{context,namespace,pod:name,uid,container:'nginx',shell:'sh'}]);
  assert.ok(inputs.includes('x'));
  assert.match(await path.innerText(),/HTTP 201/);assert.match(await commands.getByLabel('Kubernetes command output').innerText(),/nginx-pod-1 created/);
  assert.equal(identities,1);
  assert.ok(reads.length>0&&reads.every(x=>x.context===context&&x.namespace===namespace&&x.uid===uid&&x.name===name&&x.kind==='Pod'));
  assert.equal(submitCount,1);assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
  console.log('PASS: auto-open live walkthrough → accepted Pod → named UID lookup → pending → assigned worker + events → one-click UID-checked shell with keyboard input (mock Kubernetes).');
}finally{await browser.close();}
