import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const root=process.env.ATLAS_URL || 'http://127.0.0.1:8080';
const browser=await chromium.launch({...(process.env.BROWSER_PATH?{executablePath:process.env.BROWSER_PATH}:{channel:'chrome'}),headless:true});
try {
  const page=await browser.newPage({viewport:{width:1380,height:940}});
  const reads=[], errors=[];
  page.on('pageerror', e=>errors.push(e.message));
  await page.route('**/api/pod-logs?**',route=>{
    const q=new URL(route.request().url()).searchParams;
    if(q.get('context')!=='__demo__')return route.abort();
    reads.push(q);return route.continue();
  });
  await page.goto(root,{waitUntil:'domcontentloaded'});
  const nav=page.getByRole('navigation',{name:'Workspace views'});
  await page.waitForFunction(()=>document.querySelector('#home-namespace')?.value==='storefront');
  await nav.getByRole('group',{name:'Observe'}).getByRole('button',{name:'Live logs'}).click();
  const logs=page.getByRole('region',{name:'Cluster log console'});
  const feed=logs.getByRole('region',{name:'Combined log feed'});
  await feed.getByText('Owner: Deployment/catalog',{exact:true}).first().waitFor();
  assert.equal(await page.locator('#ns').inputValue(),'');
  assert.ok(reads.length>=1&&reads.every(q=>q.has('uid')&&q.has('container')));
  const count=reads.length;
  await page.waitForRequest(r=>r.url().includes('/api/pod-logs?')&&reads.length>=count,{timeout:15000});
  await logs.getByRole('button',{name:'Pause logs'}).click();
  const resource=logs.getByRole('combobox',{name:'Resource',exact:true});
  await resource.selectOption({label:'storefront / Service / catalog'});
  await feed.getByText('Owner: Deployment/catalog',{exact:true}).first().waitFor();
  await resource.selectOption({label:'storefront / Deployment / catalog'});
  await feed.getByText('Owner: Deployment/catalog',{exact:true}).first().waitFor();
  await resource.selectOption('');
  await logs.getByRole('button',{name:'Grouped'}).click();
  const podFeed=logs.getByRole('region',{name:'Pod logs feed'});
  const eventsFeed=logs.getByRole('region',{name:'Pod events feed'});
  await eventsFeed.getByText(/BackOff/).waitFor();
  assert.ok(await podFeed.isVisible());
  const color=region=>region.locator('.cl-tag').first().evaluate(el=>getComputedStyle(el).color);
  assert.notEqual(await color(eventsFeed),await color(podFeed));
  await logs.getByRole('combobox',{name:'Log category'}).selectOption('podEvent');
  assert.equal(await podFeed.count(),0);
  await page.getByLabel('Namespace',{exact:true}).fill('not-in-demo');
  await page.getByRole('button',{name:'Apply namespace'}).click();
  await logs.getByText('No log lines or timestamped Events in this scope yet.').waitFor();
  await nav.getByRole('button',{name:'Home',exact:true}).click();
  assert.equal(await page.locator('#home-namespace').inputValue(),'storefront');
  assert.deepEqual(errors,[]);
  console.log('PASS: auto-tail, cluster scope independent of Home, scope change, verified ownership, grouping, colors, filtering and pause.');
} finally { await browser.close(); }
