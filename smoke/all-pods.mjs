// Verify the packaged UI using GETs only. For optional live checks, only read
// logs in the explicitly named namespace; do not print or persist log text.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const base=process.env.ATLAS_URL||'http://127.0.0.1:8080';
const browser=await chromium.launch({...(process.env.BROWSER_PATH?{executablePath:process.env.BROWSER_PATH}:{channel:'chrome'}),headless:true});
try{
  const page=await browser.newPage({viewport:{width:1376,height:960}});
  const errors=[],writes=[],queries=[],batches=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/**',r=>{
    const request=r.request(),url=new URL(request.url());
    if(request.method()!=='GET'){writes.push(url.pathname);return r.abort();}
    if(url.pathname==='/api/pod-logs')queries.push(Object.fromEntries(url.searchParams));
    return r.continue();
  });
  page.on('response',async r=>{
    if(new URL(r.url()).pathname!=='/api/namespace-metrics'||!r.ok())return;
    try{batches.push(await r.json());}catch{/* navigation can cancel a read */}
  });
  await page.goto(base,{waitUntil:'domcontentloaded'});
  const mode=page.getByRole('button',{name:'All Pods · graphs & logs'}),board=page.getByRole('region',{name:'All Pods dashboard'});
  await page.getByLabel('Monitored workload').waitFor();
  assert.equal(queries.length,0);assert.equal(batches.length,0);
  await mode.click();
  const cards=board.getByRole('article');
  await page.waitForFunction(()=>document.querySelectorAll('.pb-grid .pb-card .pcl-window').length===2);
  await board.getByRole('region',{name:'CPU across Pods'}).getByRole('img',{name:/2 series/}).waitFor();
  await board.getByRole('region',{name:'Memory across Pods'}).getByRole('img',{name:/2 series/}).waitFor();
  assert.equal(await cards.count(),2);
  const ready=board.getByRole('article',{name:'Pod catalog-69d7dc8b7b-jz4wp'}), backoff=board.getByRole('article',{name:'Pod catalog-69d7dc8b7b-8nt2f'});
  assert.match(await ready.locator('pre').textContent(),/listening on port/);
  assert.match(await backoff.locator('pre').textContent(),/waiting for index/);
  for(const theme of ['dark','light']){
    await page.getByLabel('Appearance').selectOption(theme);
    for (const tone of ['cpu','memory']){
      const ink=await cards.locator(`.tc-card[data-tone="${tone}"] .tc-wave`).evaluateAll(es=>es.map(e=>getComputedStyle(e).color));
      assert.equal(new Set(ink).size,2,`distinct ${tone} colors in ${theme}`);
    }
    await page.setViewportSize({width:320,height:780});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),`mobile ${theme}`);
    await page.setViewportSize({width:1376,height:960});
  }
  if(process.env.ATLAS_POD_BOARD_SCREENSHOT){
    // Screenshots are taken only from the offline storefront fixture.
    await page.getByLabel('Appearance').selectOption('dark');
    await page.waitForFunction(()=>Number(document.querySelector('.pb-card .tc-inspector')?.getAttribute('aria-valuemax'))>=3,null,{timeout:25000});
    await board.screenshot({path:process.env.ATLAS_POD_BOARD_SCREENSHOT,animations:'disabled'});
  }
  await ready.getByRole('button',{name:'Pause logs'}).click();
  await ready.getByRole('button',{name:'Resume logs'}).waitFor();
  await backoff.getByRole('button',{name:'Pause logs'}).waitFor();
  await board.getByRole('button',{name:'Pause updates'}).click();
  assert.match(await ready.locator('pre').textContent(),/listening on port/);
  assert.match(await backoff.locator('pre').textContent(),/waiting for index/);
  await board.getByRole('button',{name:'Resume updates'}).click();
  await ready.getByRole('button',{name:'Resume logs'}).waitFor();
  await board.getByRole('button',{name:/Show color legend/}).click();
  await board.getByRole('button',{name:/#\d+ catalog-69d7dc8b7b-jz4wp/}).click();
  assert.equal(await board.locator('[data-series="catalog-69d7dc8b7b-8nt2f"]').first().getAttribute('opacity'),'0.12');
  await board.getByLabel('Filter Pod cards').fill('jz4wp');assert.equal(await cards.count(),1);
  await board.getByLabel('Refresh interval').selectOption('10000');
  await page.locator('#home-namespace').selectOption('staging');
  const canary=board.getByRole('article',{name:'Pod catalog-canary'});
  await canary.getByRole('slider',{name:'Inspect CPU usage'}).waitFor();
  await canary.locator('pre').waitFor();
  assert.equal(await cards.count(),1);assert.ok(queries.every(q=>q.context==='__demo__'&&q.uid));
  await page.getByRole('button',{name:'Single workload'}).click();
  await page.getByLabel('Monitored workload').waitFor();
  assert.equal(await board.count(),0);
  console.log('PASS: demo namespace comparison, distinct chart colors, independent UID-scoped logs, filter, namespace/mode changes and mobile themes.');

  const {ATLAS_LIVE_CONTEXT:context,ATLAS_LIVE_NAMESPACE:namespace}=process.env;
  if(context&&namespace){
    await page.getByLabel('Kubernetes context').selectOption(context);
    await page.getByRole('button',{name:'Enter a name'}).click();
    await page.getByLabel('Namespace name',{exact:true}).fill(namespace);
    await page.getByRole('button',{name:'Open namespace'}).click();
    await page.getByLabel('Monitored workload').waitFor({timeout:95000});
    await mode.click();
    await board.locator('.pb-card .pcl-window').first().waitFor({timeout:35000});
    // At least one real Pod must contribute two distinct numeric measurements.
    await page.waitForFunction(()=>Array.from(document.querySelectorAll('.pb-card')).some(c=>
      ['cpu','memory'].every(t=>(c.querySelector(`.tc-card[data-tone="${t}"] .tc-line`)?.getAttribute('d')||'').includes('C'))),null,{timeout:65000});
    const real=batches.filter(b=>!b.simulated&&b.namespace===namespace);
    assert.ok(real.length>=2);const last=real.at(-1),uids=new Set(last.pods.map(p=>p.uid));
    for(const card of await cards.all()){
      const name=(await card.getAttribute('aria-label')).replace(/^Pod /,'');
      assert.ok(queries.some(q=>q.context===context&&q.namespace===namespace&&q.name===name&&q.uid));
    }
    const next=board.getByRole('button',{name:'Next Pod cards'});
    if(await next.count()&&await next.isEnabled()){
      await next.click();await board.locator('.pb-card .pcl-window').first().waitFor({timeout:35000});
      assert.equal(await board.locator('[aria-label="CPU across Pods"] [data-series]').count(),uids.size);
    }
    assert.ok(queries.filter(q=>q.context===context).every(q=>q.namespace===namespace&&q.uid));
    assert.ok(uids.size>0);await board.getByRole('button',{name:'Pause updates'}).click();
    console.log(`PASS: ${context}/${namespace}, ${uids.size} measured Pods via ${last.source}, distinct real scrapes, per-card logs; no cluster writes.`);
  }
  assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
}finally{await browser.close();}
