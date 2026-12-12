// Acceptance test for the packaged app. Creates, log reads and shell sessions
// are demo-only. Optional live checks observe an existing Deployment.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base=process.env.ATLAS_URL||'http://127.0.0.1:8080';
const browser=await chromium.launch({...(process.env.BROWSER_PATH?{executablePath:process.env.BROWSER_PATH}:{channel:'chrome'}),headless:true});
try {
  const page=await browser.newPage({viewport:{width:1380,height:940}});
  const errors=[], creates=[], logs=[], sockets=[];
  page.on('pageerror', e=>errors.push(e.message));
  page.on('websocket', ws=>sockets.push(new URL(ws.url())));
  await page.route('**/api/deploy', async route=>{
    const body=route.request().postDataJSON(); creates.push(body);
    if(body.context!=='__demo__')return route.abort();
    return route.continue();
  });
  await page.route('**/api/pod-logs?**', async route=>{
    const url=new URL(route.request().url()); logs.push(url);
    return url.searchParams.get('context')==='__demo__'?route.continue():route.abort();
  });
  const nav=page.getByRole('navigation',{name:'Workspace views'});
  const workload=page.getByLabel('Monitored workload');
  const cpu=page.getByRole('slider',{name:'Inspect CPU usage'}), ram=page.getByRole('slider',{name:'Inspect Memory usage'});
  const manualNamespace=async name=>{
    await page.getByRole('button',{name:'Enter a name'}).click();
    await page.getByLabel('Namespace name',{exact:true}).fill(name);
    await page.getByRole('button',{name:'Open namespace'}).click();
  };
  const preview=async(fallback='default')=>{
    const manifest=`apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: frontend\n  namespace: employee-app\nspec:\n  replicas: 1\n  selector: {matchLabels: {app: frontend}}\n  template:\n    metadata: {labels: {app: frontend}}\n    spec:\n      containers: [{name: app, image: nginx}]\n`;
    const service=`apiVersion: v1\nkind: Service\nmetadata: {name: frontend, namespace: employee-app}\nspec:\n  type: ClusterIP\n  selector: {app: frontend}\n  ports: [{port: 80, targetPort: 80}]\n`;
    await page.getByLabel('Upload workload manifests').setInputFiles(process.env.ATLAS_FRONTEND_YAML||{name:'08-frontend.yaml',mimeType:'text/yaml',buffer:Buffer.from(manifest+'---\n'+service)});
    const destinations=page.getByRole('list',{name:'Manifest destinations'});
    for (const kind of ['Deployment','Service']){
      const row=destinations.getByRole('listitem').filter({has:page.getByText(kind,{exact:true})});
      await row.getByText('employee-app/frontend',{exact:true}).waitFor();
      await row.getByText('Namespace from YAML').waitFor();
    }
    assert.equal(await page.getByLabel('Fallback namespace').inputValue(),fallback);
  };
  await page.goto(base,{waitUntil:'domcontentloaded'});
  await page.getByRole('heading',{name:'Namespace home',exact:true}).waitFor();
  for(const name of ['Pod readiness','Pod placement','Restarts by Pod'])await page.getByRole('region',{name,exact:true}).waitFor();
  await workload.selectOption({label:'Deployment / catalog'});
  assert.equal(await page.locator('#home-namespace').inputValue(),'storefront');
  const source=page.getByLabel('Container source');
  await source.selectOption({label:'catalog-69d7dc8b7b-jz4wp / api'});
  await cpu.waitFor(); await ram.waitFor();
  assert.match(await cpu.getAttribute('aria-valuetext'),/mCPU/);
  assert.match(await ram.getAttribute('aria-valuetext'),/MiB/);
  for(const theme of ['dark','light']){
    await page.getByLabel('Appearance').selectOption(theme);
    await page.setViewportSize({width:320,height:780});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),`Home overflow at 320px in ${theme}`);
    for (const group of ['Observe','Explore','Operate'])assert.ok(await nav.getByRole('group',{name:group}).isVisible());
  }
  await page.setViewportSize({width:1380,height:940});
  assert.deepEqual([creates.length,logs.length,sockets.length],[0,0,0]);
  await page.getByRole('button',{name:'Read & follow logs'}).click();
  await page.waitForFunction(()=>{const t=document.querySelector('[aria-label="Telemetry log tail"]')?.textContent;return t && t!=='No lines received.';});
  assert.ok(logs[0].searchParams.get('uid'));
  await page.getByRole('button',{name:'Connect demo shell'}).click();
  await page.getByText('Connected to simulation').waitFor();
  const input=page.getByRole('textbox',{name:/Terminal input for/});
  await input.focus();await page.keyboard.type('help');await page.keyboard.press('Enter');
  await page.locator('#home-namespace').selectOption('staging');
  await page.waitForFunction(()=>document.querySelector('.hc-workload select option:checked')?.textContent==='Pod / catalog-canary');
  assert.equal(await input.count(),0);assert.equal(await page.getByLabel('Telemetry log tail').count(),0);
  assert.deepEqual(sockets.map(u=>u.searchParams.get('context')),['__demo__']);
  await page.getByRole('button',{name:'Browse Workloads'}).click();
  assert.equal(await page.getByRole('button',{name:'Filter Workloads'}).getAttribute('aria-pressed'),'true');
  await page.getByRole('table').getByText('catalog-canary').waitFor();
  assert.equal(await page.locator('#ns').inputValue(),'staging');
  await page.goBack({waitUntil:'domcontentloaded'});
  await manualNamespace('default');
  await nav.getByRole('button',{name:'Deploy',exact:true}).click();
  await preview();
  await page.getByLabel('Namespace policy').selectOption('single');
  assert.ok(await page.getByRole('button',{name:/Simulate deployment/}).isDisabled());
  await page.getByLabel('Namespace policy').selectOption('yaml');
  await page.getByRole('button',{name:'Simulate deployment (2)'}).click();
  await page.getByRole('region',{name:'Local simulation for frontend'}).waitFor();
  await page.getByRole('list',{name:'Manifest destinations'}).getByText('Simulated',{exact:true}).nth(1).waitFor();
  assert.deepEqual(creates.map(c=>[c.resource.kind,c.namespace,c.resource.metadata.namespace]),['Deployment','Service'].map(k=>[k,'employee-app','employee-app']));
  console.log('PASS: namespace Home, workload charts, logs, demo shell, mobile themes, categorized inventory and cross-namespace YAML simulation.');

  const {ATLAS_LIVE_CONTEXT:context,ATLAS_LIVE_NAMESPACE:ns,ATLAS_LIVE_DEPLOYMENT:name}=process.env;
  if(context&&ns&&name) {
    await nav.getByRole('button',{name:'Home',exact:true}).click();
    await page.getByLabel('Kubernetes context').selectOption(context);
    await manualNamespace(ns);
    await workload.selectOption({label:`Deployment / ${name}`},{timeout:95000});
    const samples=new Map(), deadline=Date.now()+65000;
    while(samples.size<2 && Date.now()<deadline){
      const r=await page.waitForResponse(r=>{
        const u=new URL(r.url()),q=u.searchParams;
        return r.ok() && u.pathname==='/api/telemetry' && q.get('context')===context && q.get('kind')==='Deployment' && q.get('namespace')===ns && q.get('name')===name;
      },{timeout:Math.max(1,deadline-Date.now())});
      const v=await r.json();if(v.uid&&!v.simulated&&v.measuredPods>0&&v.metricAt&&v.cpuMilli!=null&&v.memoryBytes!=null)samples.set(v.metricAt,v);
    }
    assert.equal(samples.size,2,'two distinct real CPU and memory samples');await cpu.waitFor();await ram.waitFor();
    assert.match(await cpu.getAttribute('aria-valuetext'),/mCPU/);assert.match(await ram.getAttribute('aria-valuetext'),/MiB|GiB/);
    assert.equal(new Set([...samples.values()].map(v=>v.uid)).size,1);
    const last=[...samples.values()].at(-1);
    await manualNamespace('default');
    await nav.getByRole('button',{name:'Deploy',exact:true}).click();await preview();
    assert.ok(await page.getByRole('button',{name:'Deploy resources (2)'}).isEnabled());
    if(ns==='employee-app'&&name==='frontend'){
      await nav.getByRole('button',{name:'Home',exact:true}).click();
      await manualNamespace(ns);
      await workload.selectOption({label:`Deployment / ${name}`},{timeout:95000});
      await nav.getByRole('button',{name:'Deploy',exact:true}).click();await preview(ns);
      const existing=page.getByText('Already exists in cluster',{exact:true});
      const n=await existing.count();assert.ok(n>=1);
      await page.getByRole('checkbox',{name:/Skip resources/}).check();
      assert.equal(await page.getByRole('button',{name:/Deploy resources/}).isDisabled(),n===2);
      console.log(`PASS: uploaded the two-document manifest in ${ns}; ${n}/2 resources already visible, no live create.`);
    }
    assert.equal(creates.length,2);assert.ok(logs.every(u=>u.searchParams.get('context')==='__demo__'));assert.equal(sockets.length,1);
    console.log(`PASS: ${context} ${ns}/${name} — two distinct CPU/RAM samples from ${last.metricSource}, ${last.measuredPods}/${last.podCount} Pods measured. Cross-namespace live preview verified without submitting.`);
  }
  assert.deepEqual(errors,[]);
} finally {await browser.close();}
