// Browser acceptance against a running Atlas image. Only the demo may receive a
// create; optional live verification observes a named existing workload with GET.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base=process.env.ATLAS_URL||'http://127.0.0.1:8080';
const browser=await chromium.launch({...(process.env.BROWSER_PATH?{executablePath:process.env.BROWSER_PATH}:{channel:'chrome'}),headless:true});
try {
  const page=await browser.newPage({viewport:{width:1380,height:950}});
  const errors=[],creates=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/deploy',async route=>{
    const body=route.request().postDataJSON();assert.equal(body.context,'__demo__');
    creates.push(body.resource.kind);await route.continue();
  });
  await page.goto(base,{waitUntil:'domcontentloaded'});
  assert.equal(await page.getByLabel('Kubernetes context').inputValue(),'__demo__');
  await page.getByRole('button',{name:'Deploy',exact:true}).click();
  const pod=`apiVersion: v1\nkind: Pod\nmetadata:\n  name: smoke-pod\n  namespace: demo-shop\nspec:\n  containers:\n    - name: app\n      image: nginx\n`;
  await page.locator('.deploy-drop').evaluate((el,source)=>{
    const dt=new DataTransfer();dt.items.add(new File([source],'pod.yaml',{type:'text/yaml'}));
    el.dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));
  },pod);
  await page.getByRole('list',{name:'Manifest destinations'}).getByText('demo-shop/smoke-pod').waitFor();
  assert.deepEqual(creates,[]);
  await page.getByRole('button',{name:'Simulate deployment (1)'}).click();
  await page.getByRole('region',{name:'Local simulation for smoke-pod'}).waitFor();
  const workload=(kind,name)=>JSON.stringify({apiVersion:'apps/v1',kind,metadata:{name,namespace:'demo-shop'},spec:{
    ...kind==='StatefulSet'?{serviceName:name}:{},replicas:2,selector:{matchLabels:{app:name}},
    template:{metadata:{labels:{app:name}},spec:{containers:[{name:'web',image:'nginx'}]}},
  }});
  await page.getByLabel('Upload workload manifests').setInputFiles([
    {name:'web.yaml',mimeType:'text/yaml',buffer:Buffer.from(workload('Deployment','smoke-web'))},
    {name:'data.yml',mimeType:'text/yaml',buffer:Buffer.from(workload('StatefulSet','smoke-data'))},
  ]);
  await page.getByRole('button',{name:'Simulate deployment (2)'}).click();
  await page.getByLabel('Tracked workload').selectOption({label:'demo-shop / StatefulSet / smoke-data'});
  const graph=page.getByRole('region',{name:'Local simulation for smoke-data'});
  await graph.getByRole('button',{name:/Node demo-worker-2:/}).waitFor();
  await graph.getByRole('button',{name:/Pod smoke-data-1:/}).click();
  await graph.getByRole('checkbox',{name:'Follow logs'}).check();
  await graph.getByLabel('Rollout container log text').getByText(/container started and ready/).waitFor();
  assert.ok(await graph.getByRole('list',{name:'Observed rollout events'}).getByText('Scheduled',{exact:true}).count()>0);
  await page.getByLabel('Tracked workload').selectOption({label:'demo-shop / Deployment / smoke-web'});
  await page.getByRole('button',{name:/ReplicaSet smoke-web-demo:/}).waitFor();
  await page.setViewportSize({width:320,height:780});
  await page.getByRole('button',{name:/Pod smoke-web-demo-1:/}).waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'mobile overflow');
  assert.deepEqual(creates,['Pod','Deployment','StatefulSet']);
  const {ATLAS_LIVE_CONTEXT:context,ATLAS_LIVE_NAMESPACE:ns,ATLAS_LIVE_DEPLOYMENT:name}=process.env;
  if(context&&ns&&name) {
    await page.setViewportSize({width:1380,height:950});
    await page.getByLabel('Kubernetes context').selectOption(context);
    const readings=[];
    page.on('response',async r=>{
      if(new URL(r.url()).pathname==='/api/rollout'&&r.ok())readings.push(await r.json());
    });
    await page.getByLabel('Tracked workload').selectOption({label:`${ns} / Deployment / ${name}`},{timeout:95000});
    const real=page.getByRole('region',{name:`Live rollout for ${name}`});
    await real.getByRole('button',{name:/^Node /}).first().waitFor();
    await page.waitForResponse(r=>new URL(r.url()).pathname==='/api/rollout'&&r.ok(),{timeout:30000});
    await real.getByRole('button',{name:/^Pod /}).first().focus();
    const last=readings.at(-1);assert.ok(last && last.namespace===ns && last.name===name);
    for (const n of new Set(last.pods.map(p=>p.nodeName).filter(Boolean))) {
      assert.ok(await real.getByRole('button',{name:`Node ${n}:`,exact:false}).count());
    }
    console.log(`PASS: observed ${ns}/${name}, ${last.ready}/${last.desired} ready, on ${[...new Set(last.pods.map(p=>p.nodeName).filter(Boolean))].join(', ')} (no live writes or logs requested).`);
  }
  assert.deepEqual(errors,[]);
  console.log('PASS: dropped Pod, uploaded Deployment and StatefulSet, inspected node placement, events and logs in demo.');
} finally {await browser.close();}
