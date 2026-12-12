// Production bundle smoke test: all API responses come from this loopback HTTP
// server. No kubeconfig, Kubernetes client, or running cluster is used.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { parse } from 'yaml';

const resource=(id,kind='Pod',namespace='shop')=>({id,kind,namespace,name:id,apiVersion:'v1',status:'Ready',labels:{app:'shop'},manifest:{kind,metadata:{name:id},data:{password:'DO_NOT_RENDER'}}});
const nodes=[resource('ingress','Service'),...Array.from({length:70},(_,i)=>resource(`worker-${String(i).padStart(2,'0')}`)),{...resource('scale','Event'),manifest:{reason:'Scaling',message:'Replica created',involvedObject:{kind:'Pod',name:'worker-69',namespace:'shop'}}}];
const edges=nodes.filter(n=>n.kind==='Pod').map(n=>({id:`to-${n.id}`,source:'ingress',target:n.id,relation:'selects',evidence:'spec.selector.app matches metadata.labels.app'}));
const snapshot={nodes,edges,warnings:[],updatedAt:new Date().toISOString()};
const calls=[],streams=new Set();
const server=createServer(async(req,res)=>{
  const {pathname,searchParams}=new URL(req.url,'http://127.0.0.1');
  if(pathname.startsWith('/api/'))calls.push(req.url);
  const json=data=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(data));};
  if(pathname==='/api/contexts')return json({demo:'__demo__',contexts:['test-only']});
  const ns=searchParams.get('namespace');
  if(pathname==='/api/snapshot')return json(ns&&ns!=='shop'?{...snapshot,nodes:[resource('scoped-item','Pod',ns)],edges:[]}:snapshot);
  if(pathname==='/api/stream'){
    res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});res.write(': connected\n\n');
    streams.add(res);req.on('close',()=>streams.delete(res));return;
  }
  try{
    const body=await readFile(new URL(`../dist${pathname==='/'?'/index.html':pathname}`,import.meta.url));
    res.setHeader('content-type',pathname.endsWith('.js')?'text/javascript':pathname.endsWith('.css')?'text/css':pathname.endsWith('.svg')?'image/svg+xml':'text/html');
    res.setHeader('content-security-policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    res.end(body);
  }catch{res.writeHead(404);res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const executablePath=[process.env.BROWSER_PATH,chromium.executablePath(),`${process.env['ProgramFiles(x86)']}/Microsoft/Edge/Application/msedge.exe`,'/usr/bin/chromium','/usr/bin/google-chrome'].find(v=>v&&existsSync(v));
let browser;
try{
  assert.ok(executablePath,'Set BROWSER_PATH to a local Chromium, Edge or Chrome executable.');
  browser=await chromium.launch({executablePath,headless:true});
  const page=await browser.newPage({viewport:{width:1380,height:940},colorScheme:'dark'});
  const errors=[];
  page.on('pageerror',e=>errors.push(String(e)));
  page.on('console',e=>{if(e.type()==='error')errors.push(e.text());});
  await page.goto(`http://127.0.0.1:${server.address().port}/?view=map`);
  await page.getByText('Live stream',{exact:true}).waitFor();
  await page.locator('.cy-mount canvas').first().waitFor();
  assert.match(await page.locator('.panel-bottom').innerText(),/48 of 72 nodes/);
  assert.ok(!calls.some(c=>c.includes('test-only')),'startup must not read any configured real context');
  await page.getByRole('button',{name:'Open inventory'}).click();
  assert.equal(await page.locator('tbody tr').count(),25);
  await page.getByRole('button',{name:'Next page'}).click();
  assert.match(await page.locator('.panel-bottom').innerText(),/26–50 of 72/);
  await page.getByRole('searchbox').fill('worker-69');
  await page.getByRole('button',{name:'worker-69 Pod'}).click();
  await page.getByText('Replica created',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Manifest',exact:true}).click();
  const yaml=await page.getByLabel('Pod manifest in YAML').innerText();
  assert.equal(parse(yaml).metadata.name,'worker-69');
  assert.equal(parse(yaml).data,'[redacted]');
  assert.ok(!yaml.includes('DO_NOT_RENDER'));
  await page.context().grantPermissions(['clipboard-read','clipboard-write']);
  await page.getByRole('button',{name:'Copy YAML manifest'}).click();
  assert.equal((await page.evaluate(()=>navigator.clipboard.readText())).replace(/\r\n/g,'\n'),yaml);
  const downloading=page.waitForEvent('download');
  await page.getByRole('button',{name:'Download YAML manifest'}).click();
  const file=await downloading;
  assert.equal(file.suggestedFilename(),'shop-pod-worker-69.yaml');
  assert.equal(await readFile(await file.path(),'utf8'),yaml);
  await page.getByRole('button',{name:'JSON',exact:true}).click();
  assert.deepEqual(JSON.parse(await page.getByLabel('Pod manifest in JSON').innerText()),parse(yaml));
  await page.getByRole('button',{name:'Overview',exact:true}).click();
  await page.getByRole('button',{name:'Focus connections'}).click();
  assert.match(await page.locator('.panel-bottom').innerText(),/2 nodes\s+1 edge\b/);
  await page.locator('.wire-row').first().click();
  await page.getByText('spec.selector.app matches metadata.labels.app',{exact:true}).waitFor();
  // Inspect Cytoscape's registered core to verify a genuine live update does not
  // silently reset a user's camera. No testing API is exposed in the app.
  await page.getByRole('button',{name:'Zoom in'}).click();
  const camera=()=>page.locator('.cy-mount').evaluate(el=>({zoom:el._cyreg.cy.zoom(),pan:el._cyreg.cy.pan()}));
  const before=await camera();
  for(const s of streams)s.write(`event: snapshot\ndata: ${JSON.stringify({...snapshot,nodes:nodes.map(n=>n.id==='worker-69'?{...n,status:'Warning'}:n)})}\n\n`);
  await page.locator('.stats .gold>strong').filter({hasText:'1'}).waitFor();
  assert.deepEqual(await camera(),before);
  for(const s of streams)s.write('event: warning\ndata: {"message":"Scope warning from stream."}\n\n');
  await page.getByText('1 inventory warning').click();await page.getByText('Scope warning from stream.').waitFor();
  await page.getByRole('searchbox').fill('');
  await page.getByRole('textbox',{name:'Namespace',exact:true}).or(page.getByRole('combobox',{name:'Namespace',exact:true})).fill('unlisted-scope');
  await page.getByRole('button',{name:'Apply namespace'}).click();
  await page.getByText('Live stream',{exact:true}).waitFor();
  assert.ok(calls.some(c=>c.includes('namespace=unlisted-scope')));
  await page.getByLabel('Appearance').selectOption('light');await page.reload();
  await page.getByText('Live stream',{exact:true}).waitFor();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
  await page.setViewportSize({width:360,height:780});await page.emulateMedia({reducedMotion:'reduce'});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'mobile layout must fit');
  await page.getByRole('button',{name:'Expand map'}).click();await page.keyboard.press('Escape');
  assert.equal(await page.locator('.topology-stage.expanded').count(),0);
  assert.deepEqual(errors,[]);
  console.log('Production browser smoke passed: graph, stream, camera, inspector, filters, pagination, themes and mobile layout.');
}finally{
  await browser?.close();
  for(const stream of streams)stream.end();
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
}
