// node test/zoom-browser.mjs — real Chromium, production UI built in memory,
// loopback fixture APIs only. BROWSER_PATH can point at an installed browser.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {build} from 'vite';

const root = new URL('../', import.meta.url);
const built = await build({root: fileURLToPath(root), logLevel: 'error', build: {write: false}});
const assets = new Map((Array.isArray(built) ? built : [built]).flatMap(b => b.output.map(a =>
  ['/'+a.fileName, a.type === 'chunk' ? a.code : a.source])));
assets.set('/atlas.svg', await readFile(new URL('public/atlas.svg', root)));
const nodes = Array.from({length: 48}, (_, i) => ({
  id: `item-${i}`, name: `item-${i}`, namespace:'zoom', kind: i%2 ? 'Pod' : 'ReplicaSet',
  status:'Ready', apiVersion:'v1', labels:{}, manifest:{metadata:{name:`item-${i}`}},
}));
const edge = (s,t,relation) => ({id:`${s}-${t}`, source:`item-${s}`, target:`item-${t}`, relation, evidence:'fixture'});
const edges = [...Array.from({length:24}, (_,i)=>edge(2*i,2*i+1,'owns')),edge(1,3,'selects')];
const snapshot = {nodes, edges, warnings:[], updatedAt:new Date().toISOString()};
const streams = new Set();
const server = createServer((req,res)=>{
  const {pathname} = new URL(req.url,'http://127.0.0.1');
  if (pathname === '/api/stream') {
    res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});
    res.write(': open\n\n'); streams.add(res); req.on('close',()=>streams.delete(res)); return;
  }
  if (pathname === '/api/contexts' || pathname === '/api/snapshot') {
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify(pathname === '/api/contexts' ? {contexts:[],demo:'__demo__'} : snapshot)); return;
  }
  const asset = assets.get(pathname === '/' ? '/index.html' : pathname);
  if (!asset) { res.writeHead(404); res.end(); return; }
  res.setHeader('content-type',pathname.endsWith('.js')?'text/javascript':pathname.endsWith('.css')?'text/css':pathname.endsWith('.svg')?'image/svg+xml':'text/html');
  res.end(asset);
});
const publish = data => {
  assert.ok(streams.size);
  for (const stream of streams) stream.write(`event: snapshot\ndata: ${JSON.stringify(data)}\n\n`);
};
const executablePath = [process.env.BROWSER_PATH,chromium.executablePath(),
  `${process.env['ProgramFiles(x86)']}/Microsoft/Edge/Application/msedge.exe`,
  `${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`,
  '/usr/bin/chromium','/usr/bin/google-chrome'].find(v=>v && existsSync(v));
assert.ok(executablePath, 'Set BROWSER_PATH to a local Chromium, Edge or Chrome executable.');

const near = (a,b,what,tolerance=1e-6) => assert.ok(Math.abs(a-b) < tolerance,`${what}: ${a} vs ${b}`);
const modelAt = (c,x,y) => ({x:(x-c.x)/c.z, y:(y-c.y)/c.z});
function samePoint(a,b,what,tolerance) {
  near(a.x,b.x,`${what} (x)`,tolerance); near(a.y,b.y,`${what} (y)`,tolerance);
}
const middle = c => modelAt(c,c.w/2,c.h/2);
let browser;
try {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  browser = await chromium.launch({executablePath,headless:true});
  const page = await browser.newPage({viewport:{width:1380,height:940},hasTouch:true,reducedMotion:'reduce'});
  const errors = [];
  page.on('pageerror',e=>errors.push(String(e)));
  await page.goto(`http://127.0.0.1:${server.address().port}/?view=map`);
  const mount = page.getByRole('group',{name:'Interactive resource graph. Use Inventory for a keyboard-accessible resource list.'});
  const button = name => page.getByRole('button',{name,exact:true});
  const level = page.getByRole('combobox',{name:'Zoom level'});
  const paint = () => page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const camera = () => mount.evaluate(el => {
    const cy = el._cyreg.cy, {x,y} = cy.pan();
    return {z:cy.zoom(),x,y,w:cy.width(),h:cy.height()};
  });
  const assertFit = async (target='all') => {
    const {box,w,h} = await mount.evaluate((el,target)=>{
      const cy = el._cyreg.cy;
      const picked = cy.$(target==='edge'?'edge.picked':'node.picked');
      const group = target==='all'?cy.elements():target==='node'?picked.closedNeighborhood():picked.union(picked.connectedNodes());
      if (!group.length) throw Error(`Missing ${target} fit target`);
      return {box:group.renderedBoundingBox(),w:cy.width(),h:cy.height()};
    },target);
    assert.ok(box.x1>=0 && box.x2<=w && box.y1>=0 && box.y2<=h-45,`${target} fits above controls`);
    near((box.x1+box.x2)/2,w/2,'fit centered horizontally',2);
    near((box.y1+box.y2)/2,h/2,'fit centered vertically',2);
  };
  await page.getByText('Live stream',{exact:true}).waitFor();
  await mount.locator('canvas').first().waitFor();
  await button('Fit graph').click();
  await assertFit();
  assert.ok(await button('Fit selection').isDisabled());

  // Buttons, typed presets and focused keyboard zoom preserve the map center.
  const initial = await camera();
  await level.selectOption('1');
  samePoint(middle(initial),middle(await camera()),'preset anchor');
  await button('Zoom in').click();
  near((await camera()).z,1.25,'zoom in step');
  await mount.focus(); await page.keyboard.press('-');
  near((await camera()).z,1,'zoom out shortcut');
  await page.keyboard.press('ArrowRight');
  near((await camera()).x,initial.w/2-middle(initial).x-64,'right pan');
  await button('Refresh snapshot').focus(); await page.keyboard.press('=');
  near((await camera()).z,1,'shortcut outside map ignored');

  // Trusted mouse wheel must not scroll the page or zoom twice; check the
  // specific world point under an off-center cursor, not just the scale.
  await mount.scrollIntoViewIfNeeded();
  const rect = await mount.boundingBox();
  const x = Math.round(rect.x+rect.width*.31), y = Math.round(rect.y+rect.height*.42);
  const before = await camera(), scroll = await page.evaluate(()=>scrollY);
  await page.mouse.move(x,y); await page.mouse.wheel(0,-100);
  await page.waitForFunction(()=>document.querySelector('.cy-mount')._cyreg.cy.zoom()>1);
  const after = await camera();
  near(after.z,before.z*Math.exp(.25),'one wheel owner');
  samePoint(modelAt(before,x-rect.x,y-rect.y),modelAt(after,x-rect.x,y-rect.y),'wheel cursor anchor');
  assert.equal(await page.evaluate(()=>scrollY),scroll);
  await paint();
  assert.equal(await level.evaluate(el=>el.selectedOptions[0].textContent),`${Math.round(after.z*100)}%`);

  // Inject a burst before one paint (ordinary pixel, ctrl+pixel and line-mode
  // wheels with different anchors). Count actual Cytoscape viewport commits.
  const burst = await mount.evaluate(async el=>{
    const cy = el._cyreg.cy, rect = el.getBoundingClientRect();
    let z = cy.zoom(), pan={...cy.pan()}, writes=0;
    const count=()=>writes++;
    cy.on('viewport',count);
    for (let i=0;i<36;i++) {
      const x=Math.round(rect.left+50+3*i), y=Math.round(rect.top+80+2*i);
      const ctrlKey=i%3===0, deltaMode=i%3===1?1:0, deltaY=deltaMode?1:-2.5;
      const ratio=Math.exp(-deltaY*(deltaMode?16:1)*(ctrlKey?.01:.0025));
      z*=ratio;
      pan={x:(x-rect.left)+(pan.x-(x-rect.left))*ratio,y:(y-rect.top)+(pan.y-(y-rect.top))*ratio};
      el.dispatchEvent(new WheelEvent('wheel',{clientX:x,clientY:y,deltaY,deltaMode,ctrlKey,bubbles:true,cancelable:true}));
    }
    await new Promise(r=>requestAnimationFrame(r));
    cy.off('viewport',count);
    return {writes,z,pan};
  });
  assert.equal(burst.writes,1,'wheel burst committed once');
  const batched=await camera();
  near(batched.z,burst.z,'no lost/doubled deltas');
  samePoint(batched,burst.pan,'moving cursor anchors');

  // Excess wheel deltas land exactly on the limits. Opposite input works
  // immediately even after a long run of saturated samples.
  for(const [deltaY,limit,disabled] of [[-5000,8,'Zoom in'],[5000,.02,'Zoom out']]) {
    await mount.evaluate((el,deltaY)=>{
      for(let i=0;i<100;i++) el.dispatchEvent(new WheelEvent('wheel',{deltaY,bubbles:true,cancelable:true}));
    },deltaY);
    await paint();
    near((await camera()).z,limit,'hard limit');
    assert.ok(await button(disabled).isDisabled());
    assert.equal(await level.evaluate(el=>el.selectedOptions[0].textContent),`${limit*100}%`);
  }
  await button('Zoom in').click();
  near((await camera()).z,.025,'immediate reversal at limit');
  // Fit takes precedence over any queued wheel work from the previous view.
  await mount.evaluate(el=>{
    el.dispatchEvent(new WheelEvent('wheel',{deltaY:-70,bubbles:true,cancelable:true}));
    document.querySelector('button[aria-label="Fit graph"]').click();
  });
  await paint(); await assertFit();
  await level.selectOption('1');

  // Physical two-finger touch input (not a synthetic wheel). Ensure a browser
  // also delivering ctrl+wheel during that pinch cannot double-apply it.
  const cdp=await page.context().newCDPSession(page);
  const cx=Math.round(rect.x+rect.width/2), cy=Math.round(rect.y+rect.height/2);
  const fingers=r=>[{x:cx-r,y:cy,id:1},{x:cx+r,y:cy,id:2}];
  const prePinch=await camera();
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:fingers(115)});
  await mount.evaluate(el=>el.dispatchEvent(new WheelEvent('wheel',{deltaY:-40,ctrlKey:true,bubbles:true,cancelable:true})));
  await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:fingers(150)});
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await paint();
  const pinched=await camera();
  near(pinched.z,150/115,'one native pinch zoom',.001);
  samePoint(modelAt(prePinch,cx-rect.x,cy-rect.y),modelAt(pinched,cx-rect.x,cy-rect.y),'native pinch anchor',.1);
  assert.equal(await level.evaluate(el=>el.selectedOptions[0].textContent),'130%');

  // Streaming data changes, empty snapshots, window resize and expand must
  // not throw away the user's camera. Resize changes pan only by half the size delta.
  publish({...snapshot,nodes:nodes.map(n=>n.id==='item-1'?{...n,status:'Warning'}:n)});
  await page.waitForFunction(()=>document.querySelector('.cy-mount')._cyreg.cy.$('node.alert').length===1);
  assert.deepEqual(await camera(),pinched,'live snapshot preserves camera');
  assert.equal(await mount.evaluate(el=>el._cyreg.cy.$('.changed').length),0,'no update pulse with reduced motion');
  publish({...snapshot,nodes:[],edges:[]});
  await page.waitForFunction(()=>document.querySelector('.cy-mount')._cyreg.cy.nodes().length===0);
  assert.ok(await button('Fit graph').isDisabled());
  publish(snapshot);
  await page.waitForFunction(()=>document.querySelector('.cy-mount')._cyreg.cy.nodes().length===48);
  assert.deepEqual(await camera(),pinched,'repopulated live graph preserves camera');
  await page.setViewportSize({width:1150,height:850}); await paint();
  const resized=await camera();
  assert.notEqual(resized.w,pinched.w);
  near(resized.z,pinched.z,'resize scale');
  samePoint(middle(resized),middle(pinched),'resize center');
  await button('Expand map').click(); await paint();
  const expanded=await camera();
  assert.ok(expanded.w>resized.w);
  samePoint(middle(expanded),middle(resized),'expand center');
  near(expanded.z,resized.z,'expand scale');
  await page.keyboard.press('Escape'); await paint();
  const collapsed=await camera();
  assert.equal(collapsed.w,resized.w);
  assert.equal(collapsed.h,resized.h);
  samePoint(collapsed,resized,'collapse round trip');
  near(collapsed.z,resized.z,'collapse scale');

  // Hit real rendered nodes and edges. Node fit includes its immediate wires;
  // edge fit includes both endpoints without changing the displayed graph.
  async function clickElement(id,edge=false) {
    const pixel=await mount.evaluate((el,{id,edge})=>{
      const item=el._cyreg.cy.getElementById(id);
      return edge?item.renderedMidpoint():item.renderedPosition();
    },{id,edge});
    const b=await mount.boundingBox();
    await page.mouse.click(b.x+pixel.x,b.y+pixel.y);
  }
  for (const view of ['Resource map','Wiring']) {
    await button(view).click(); await button('Fit graph').click();
    const whole=await camera();
    await clickElement('n:item-1');
    assert.ok(await mount.evaluate(el=>document.activeElement===el),'mouse click focuses graph shortcuts');
    await page.keyboard.press('s');
    await assertFit('node');
    assert.ok((await camera()).z>whole.z,'local neighborhood gets more detail');
    assert.ok(await mount.evaluate(el=>el._cyreg.cy.$('edge.incident').every(e=>e.style('line-style')!=='dashed')),'no selection sweep with reduced motion');
    if(view==='Wiring') {
      await clickElement('e:1-3',true);
      await button('Fit selection').click();
      await assertFit('edge');
    }
    await mount.focus(); await page.keyboard.press('0');
    await assertFit();
  }
  await page.setViewportSize({width:320,height:780}); await paint();
  const toolbar=await page.getByRole('group',{name:'Map controls'}).boundingBox(), map=await mount.boundingBox();
  assert.ok(toolbar.x>=map.x && toolbar.x+toolbar.width<=map.x+map.width,'all controls reachable on narrow screens');
  assert.deepEqual(errors,[]);
  console.log('Zoom browser checks passed: controls, fit targets, anchors, gesture ownership, batching, limits, live updates and resize.');
} finally {
  await browser?.close();
  for (const stream of streams) stream.end();
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
}
