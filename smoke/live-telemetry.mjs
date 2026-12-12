// Optional read-only acceptance test against an explicitly selected workload.
// Does not open logs, execute a Pod shell, or modify cluster resources.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const {ATLAS_LIVE_CONTEXT:context,ATLAS_LIVE_NAMESPACE:ns,ATLAS_LIVE_DEPLOYMENT:name,BROWSER_PATH}=process.env;
assert.ok(context&&ns&&name,'Set ATLAS_LIVE_CONTEXT, ATLAS_LIVE_NAMESPACE and ATLAS_LIVE_DEPLOYMENT.');
const browser=await chromium.launch({...(BROWSER_PATH?{executablePath:BROWSER_PATH}:{channel:'chrome'}),headless:true});
try {
  const page=await browser.newPage({viewport:{width:1360,height:940}});
  const samples=[], errors=[];
  page.on('pageerror',err=>errors.push(String(err)));
  page.on('response',async r=>{
    const url=new URL(r.url());
    if(url.pathname!=='/api/telemetry')return;
    try {samples.push(await r.json());}catch{/* navigation can cancel an in-flight poll */}
  });
  await page.goto(process.env.ATLAS_URL||'http://127.0.0.1:8080',{waitUntil:'domcontentloaded'});
  await page.getByLabel('Kubernetes context').selectOption(context);
  await page.getByRole('button',{name:'Monitor',exact:true}).click();
  await page.locator('#ns').fill(ns);await page.locator('#ns').press('Enter');
  await page.getByRole('tab',{name:'Deployments',exact:true}).click({timeout:95000});
  await page.getByLabel('Chart workload').selectOption({label:`${ns} / ${name}`});
  await page.getByRole('button',{name:'Open live charts'}).click();
  const cpu=page.getByRole('slider',{name:'Inspect CPU usage'});
  await cpu.waitFor();
  await page.waitForFunction(()=>Number(document.querySelector('[aria-label="Inspect CPU usage"]')?.getAttribute('aria-valuemax'))>=2,null,{timeout:65000});
  assert.ok(new Set(samples.filter(v=>!v.simulated&&v.cpuMilli!=null&&v.memoryBytes!=null&&v.measuredPods>0).map(v=>v.metricAt)).size>=2,'Two distinct real metric readings are required');
  await cpu.focus();await page.keyboard.press('Home');
  assert.match(await cpu.getAttribute('aria-valuetext'),/mCPU/);
  await page.getByRole('button',{name:'Pause sampling'}).click();
  assert.deepEqual(errors,[]);
  console.log(`PASS: ${context} ${ns}/${name} — two distinct CPU/RAM samples; ${samples.at(-1).metricSource}; ${samples.at(-1).measuredPods}/${samples.at(-1).podCount} Pods measured.`);
} finally {await browser.close();}
