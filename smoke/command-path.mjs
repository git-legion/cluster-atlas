// Browser acceptance against the packaged app. Demo is offline. The optional
// live cases are named reads and a Kubernetes server-side dry run only.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const browser=await chromium.launch({...(process.env.BROWSER_PATH?{executablePath:process.env.BROWSER_PATH}:{channel:'chrome'}),headless:true});
try{
  const page=await browser.newPage({viewport:{width:1360,height:940}});
  const errors=[],allowed=new Set(),requests=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/playground/command',route=>{
    const body=route.request().postDataJSON();requests.push(body.command);
    if(body.context!=='__demo__'&&!allowed.has(body.command))return route.abort();
    return route.continue();
  });
  const url=new URL(process.env.ATLAS_URL||'http://127.0.0.1:8080');url.searchParams.set('view','playground');
  await page.goto(url.href,{waitUntil:'domcontentloaded'});
  const console=page.getByRole('region',{name:'Kubernetes commands'}),cmd=console.getByLabel('Kubernetes command',{exact:true});
  const output=console.getByLabel('Kubernetes command output');
  const run=async value=>{
    const previous=requests.length;
    await cmd.fill(value);
    const reply=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/playground/command',{timeout:45000});
    await console.getByRole('button',{name:'Run',exact:true}).click();
    const response=await reply;
    assert.ok(response.ok(),`command rejected before execution: HTTP ${response.status()}`);
    assert.match(response.headers()['content-type'],/application\/x-ndjson/);
    await console.locator('.pg-output-title [role=status]').filter({hasText:/^(Completed|Failed) · Run /}).waitFor();
    await console.getByRole('button',{name:'Cancel',exact:true}).waitFor({state:'hidden',timeout:15000});
    assert.equal(requests.length,previous+1,'a single click must not retry a command');
    return console.locator('.pg-output-title [role=status]').innerText();
  };
  await page.getByLabel('Playground namespace').selectOption('storefront');
  const demo=await run('kubectl run nginx-pod --image=nginx');
  assert.match(demo,/Completed/);
  await console.getByText('Simulated trace',{exact:true}).waitFor();
  assert.doesNotMatch(await console.getByRole('list',{name:'Execution stages'}).innerText(),/HTTP [1-5]\d\d/);
  assert.ok((await output.innerText()).includes('nginx-pod'));
  const {ATLAS_LIVE_CONTEXT:context,ATLAS_LIVE_NAMESPACE:ns,ATLAS_LIVE_DEPLOYMENT:dep}=process.env;
  if(context&&ns&&dep){
    await page.getByLabel('Kubernetes context').selectOption(context);
    await page.locator('#ns').fill(ns);await page.locator('#ns').press('Enter');
    await page.getByRole('region',{name:'Playground target'}).getByText(ns,{exact:true}).waitFor();
    const name=`atlas-playground-dry-${Date.now().toString(36)}`;
    const get=`kubectl get deployment ${dep} -o name`,dry=`kubectl run ${name} --image=nginx --dry-run=server`,absent=`kubectl get pod ${name}`;
    for(const c of [get,dry,absent])allowed.add(c);
    const read=await run(get);
    assert.match(read,/Completed/);await console.getByText('Exit code: 0',{exact:true}).waitFor();
    assert.match(await output.innerText(),/deployment(?:\.apps)?\//);
    const created=await run(dry);
    assert.match(created,/Completed/);
    const measured=console.getByRole('button',{name:new RegExp(`Inspect stage .*POST /api/v1/namespaces/${ns}/pods, OK`)});
    assert.match(await measured.innerText(),/HTTP 201 · \d+ ms/,'expected a measured Pod POST');
    await console.getByRole('button',{name:/^stdout received/}).click();
    assert.ok((await output.innerText()).includes(name));
    assert.equal(await page.getByRole('region',{name:'Related workload observations'}).count(),0,'no rollout for dry run');
    await page.setViewportSize({width:320,height:780});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'mobile Playground overflow');
    const missing=await run(absent);
    assert.match(missing,/Failed/);
    assert.match(await console.getByRole('button',{name:new RegExp(`Inspect stage .*GET /api/v1/namespaces/${ns}/pods/${name}, Error`)}).innerText(),/HTTP 404/,'dry run must not persist a Pod');
    assert.match(await output.innerText(),/not.?found|404/i);
    const watch=`kubectl get pods --field-selector=metadata.name=${name} --watch`;
    allowed.add(watch);await cmd.fill(watch);await console.getByRole('button',{name:'Run',exact:true}).click();
    await console.getByRole('button',{name:/Inspect stage .*kubectl process started/}).waitFor();
    await console.getByRole('button',{name:'Cancel',exact:true}).click();
    await console.locator('.pg-output-title [role=status]').filter({hasText:/Canceled/}).waitFor();
    const pod=process.env.ATLAS_LIVE_POD;
    if(pod){
      await page.setViewportSize({width:1550,height:1000});
      const inspect=`kubectl get pod ${pod}`;allowed.add(inspect);
      assert.match(await run(inspect),/Completed/);
      const guide=console.getByRole('region',{name:'Kubernetes protocol walkthrough'});
      const live=guide.getByRole('region',{name:'Live workload map'});
      await live.getByRole('group',{name:/^Worker node /}).waitFor();
      await live.getByRole('button',{name:`Open terminal for ${pod}`,exact:true}).waitFor();
      const events=live.getByRole('region',{name:'Related Kubernetes events'});
      assert.ok(await events.isVisible());
      assert.equal(await live.getByRole('region',{name:'In-Pod terminal'}).count(),0);
      if(process.env.ATLAS_MAP_CAPTURE)await live.screenshot({path:process.env.ATLAS_MAP_CAPTURE,animations:'disabled'});
      globalThis.console.log(`PASS: observed ${pod} in its real worker box with a terminal action; no exec performed.`);
    }
    globalThis.console.log(`PASS: ${context}/${ns}: real kubectl stdout, timed API POST/201 (server dry run), GET/404, failure output and canceling a running watch. No Pod was created.`);
  }
  assert.deepEqual(errors,[]);
  globalThis.console.log('PASS: offline kubectl run is clearly distinguished from live command evidence.');
}finally{await browser.close();}
