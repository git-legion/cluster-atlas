// Browser integration: provider responses are mocked, except optional keyless
// inference against an explicitly selected local model using demo inventory.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const root=process.env.ATLAS_URL || 'http://127.0.0.1:8080';
const browser=await chromium.launch({...(process.env.BROWSER_PATH?{executablePath:process.env.BROWSER_PATH}:{channel:'chrome'}),headless:true});
try {
  const page=await browser.newPage({viewport:{width:1380,height:940}});
  const errors=[], chats=[], creates=[], confirmations=[];
  page.on('pageerror', e=>errors.push(e.message));
  const manifest='apiVersion: v1\nkind: Pod\nmetadata: {name: draft-for-review}\nspec:\n  containers: [{name: app, image: nginx}]';
  const deleteDemo='delete a pod named catalog-69d7dc8b7b-8nt2f from storefront namespace';
  const longReply=`## Namespace overview\n\nThis is a demo walkthrough of how to investigate a workload.\n\n### Start with readiness\n\nCompare the Deployment’s desired and ready replicas, then inspect its Pods for failed probes or repeated restarts.\n\n### Follow the connections\n\nOpen the resource map to trace the Deployment to its ReplicaSet and Pods. In Monitor, compare those Pods with the Service’s published endpoints.\n\n### Example observation history\n\n\`\`\`text\n${Array.from({length:80},(_,i)=>`Sample ${i+1}  ·  simulated readiness observation`).join('\n')}\n\`\`\`\n\n`;
  await page.route('**/api/ai/chat?**', async route=>{
    const req=route.request(), url=new URL(req.url());
    chats.push({context:url.searchParams.get('context'),namespace:url.searchParams.get('namespace'),authed:!!req.headers()['authorization'],...req.postDataJSON()});
    if(chats.at(-1).messages.at(-1).content===deleteDemo){
      assert.equal(chats.at(-1).context,'__demo__');
      assert.equal(chats.at(-1).provider,'ollama-local');
      return route.continue(); // Exact named deletion is planned locally, without inference.
    }
    return route.fulfill({json:{reply:`${chats.at(-1).provider==='ollama-local'?longReply:''}### Deployment review\n\n- **Ready** for inspection.\n\n\`\`\`yaml\n${manifest}\n\`\`\``}});
  });
  await page.route('**/api/deploy', route=>{creates.push('unexpected write');return route.abort();});
  await page.route('**/api/ai/action',route=>{
    const body=route.request().postDataJSON();
    if(body.context!=='__demo__'||body.namespace!=='storefront')return route.abort();
    confirmations.push(body);return route.continue();
  });
  await page.goto(root,{waitUntil:'domcontentloaded'});
  const nav=page.getByRole('navigation',{name:'Workspace views'});
  const open=()=>nav.getByRole('button',{name:'Cluster Copilot'}).click();
  const config=page.getByRole('tab',{name:'Configuration',exact:true});
  const chat=page.getByRole('tab',{name:'Chat',exact:true});
  const banner=page.getByRole('banner');
  for(const [width,theme] of [[1380,'light'],[375,'dark']]){
    await page.setViewportSize({width,height:800});
    await page.evaluate(()=>window.scrollTo(0,0));
    await page.getByLabel('Appearance').selectOption(theme);
    await page.getByRole('link',{name:'Metrics, logs & shell'}).click();
    await page.waitForFunction(()=>window.scrollY>100);
    const anchor=await page.locator('#home-workloads').boundingBox(), bar=await banner.boundingBox();
    assert.ok(Math.abs(bar.y)<1 && anchor.y>=bar.height-1,`sticky masthead must not cover anchor (${width}px)`);
    const liveLogs=nav.getByRole('button',{name:'Live logs',exact:true});
    await liveLogs.click({trial:true}); // Hit-test at the current page scroll offset.
    assert.ok(await page.evaluate(()=>window.scrollY>100));
    const effect=await banner.evaluate(el=>getComputedStyle(el).backdropFilter);
    assert.match(effect,/blur\(/);
  }
  await page.setViewportSize({width:1380,height:940});
  await nav.getByRole('button',{name:'Resource map',exact:true}).click();
  await page.getByRole('button',{name:'Expand map',exact:true}).click();
  assert.ok(await page.evaluate(()=>!!document.elementFromPoint(innerWidth/2,24)?.closest('.topology-stage.expanded')),
    'the expanded map must still overlay the pinned navigation');
  await page.getByRole('button',{name:'Close expanded map',exact:true}).click();
  await open();
  await page.getByRole('button',{name:'Clear namespace',exact:true}).click();
  await page.getByLabel('Namespace',{exact:true}).fill('storefront');
  await page.getByRole('button',{name:'Apply namespace'}).click();
  await page.getByText('Namespace · storefront',{exact:true}).waitFor();
  await page.getByLabel('OpenAI API key').fill('sk-browser-fixture');
  await page.getByRole('button',{name:'Enable Cluster Copilot'}).click();
  const focus=page.getByRole('combobox',{name:/Resource focus/});
  await focus.selectOption({label:'Deployment / catalog'});
  assert.equal(chats.length,0);
  await page.getByRole('button',{name:'Manifest',exact:true}).click();
  const draft=page.getByLabel('Your question');
  await draft.press('End');
  await draft.press('Shift+Enter');
  assert.ok((await draft.inputValue()).includes('\n'));assert.equal(chats.length,0);
  await draft.press('Enter');
  const transcript=page.getByRole('log');
  await transcript.getByRole('heading',{name:'Deployment review'}).waitFor();
  assert.equal(await transcript.locator('strong').textContent(),'Ready');
  assert.ok(await page.getByRole('button',{name:'Voice typing',exact:true}).isVisible());
  if(process.env.ATLAS_CAPTURE_DEMO){
    await page.getByLabel('Appearance').selectOption('dark');
    await transcript.screenshot({path:'artifacts/copilot-formatted-reply.png'});
  }
  await page.getByRole('button',{name:'Review in Deploy',exact:true}).click();
  assert.equal(chats.length,1);
  assert.equal(chats[0].context,'__demo__');
  assert.equal(chats[0].namespace,'storefront');
  assert.match(chats[0].resourceId,/Deployment\/storefront\/catalog$/);
  assert.equal(await page.getByLabel('Required namespace').inputValue(),'storefront');
  assert.equal((await page.getByLabel(/Manifest YAML/).inputValue()).trim(),manifest);
  await page.getByRole('list',{name:'Manifest destinations'}).getByText('storefront/draft-for-review').waitFor();
  assert.equal(creates.length,0);
  await open();
  await transcript.getByRole('heading',{name:'Deployment review'}).waitFor();
  assert.equal(await focus.inputValue(),chats[0].resourceId);
  await config.click();
  await page.getByRole('button',{name:'Disable & forget key'}).click();
  assert.equal(await page.getByLabel('OpenAI API key').inputValue(),'');
  const provider=page.getByLabel('Provider',{exact:true}), model=page.getByLabel('Model ID');
  assert.deepEqual(await provider.locator('option').allTextContents(),['OpenAI','Anthropic','Google Gemini','Ollama Cloud','Local Ollama','OpenRouter','LiteLLM']);
  await provider.selectOption('litellm');
  await model.fill('my-team-alias');
  await page.getByLabel('LiteLLM API key').fill('proxy-fixture-token');
  await page.getByRole('button',{name:'Enable Cluster Copilot'}).click();
  await page.getByLabel('Your question').fill('What needs attention?');
  await page.getByRole('button',{name:'Send',exact:true}).click();
  await page.getByRole('button',{name:'Review in Deploy',exact:true}).waitFor();
  assert.ok(chats.at(-1).authed && chats.at(-1).provider==='litellm' && chats.at(-1).model==='my-team-alias');
  await config.click();
  await provider.selectOption('ollama-local');
  assert.equal(await page.getByLabel('LiteLLM API key').count(),0);
  assert.equal(await page.getByRole('button',{name:'Review in Deploy',exact:true}).count(),0);
  await page.getByRole('button',{name:'Enable Cluster Copilot'}).click();
  await page.getByLabel('Your question').fill('Summarize this namespace.');
  await page.getByRole('button',{name:'Send',exact:true}).click();
  await page.getByRole('button',{name:'Review in Deploy',exact:true}).waitFor();
  assert.ok(!chats.at(-1).authed && chats.at(-1).provider==='ollama-local' && chats.at(-1).messages.length===1);
  for (const [width,height] of [[1380,940],[375,740],[320,568]]){
    await page.setViewportSize({width,height});
    await transcript.evaluate(el=>el.scrollTop=el.scrollHeight);
    await page.waitForFunction(()=>{const el=document.querySelector('.ai-transcript');return el.scrollTop>el.clientHeight;});
    const layout=()=>page.evaluate(()=>{
      const rect=selector=>document.querySelector(selector).getBoundingClientRect();
      return {pageY:window.scrollY,headerY:rect('.ai-header').top,composerY:rect('.ai-compose').top,composerBottom:rect('.ai-compose').bottom};
    });
    const before=await layout();
    assert.ok(before.composerBottom<=height+1 && before.pageY===0,`composer should fit viewport at ${width}: ${JSON.stringify(before)}`);
    await transcript.hover();
    await page.mouse.wheel(0,-240);
    await page.waitForFunction(()=>{const el=document.querySelector('.ai-transcript');return el.scrollHeight-el.clientHeight-el.scrollTop>60;});
    await draft.fill('Keep this draft');
    const pos=await transcript.evaluate(el=>el.scrollTop);
    await config.click();
    await provider.waitFor();
    assert.equal(await transcript.count(),0);
    await chat.click();
    assert.equal(await draft.inputValue(),'Keep this draft');
    assert.equal(await transcript.evaluate(el=>el.scrollTop),pos);
    assert.deepEqual(await layout(),before,`chat frame moved at ${width}px`);
    await transcript.getByRole('heading',{name:'Namespace overview'}).waitFor();
  }
  await page.setViewportSize({width:1380,height:940});
  if(process.env.ATLAS_CAPTURE_DEMO){
    await draft.fill('');
    await transcript.evaluate(el=>el.scrollTop=0);
    await transcript.focus();
    await page.screenshot({path:'artifacts/copilot-workspace.png'});
  }
  await page.getByRole('button',{name:'New chat',exact:true}).click();
  await draft.fill(deleteDemo);
  await draft.press('Enter');
  const card=page.getByRole('region',{name:'Proposed resource change'});
  await card.getByRole('button',{name:'Simulate with agent'}).waitFor();
  assert.match(await card.innerText(),/--namespace=storefront delete pods\/catalog-69d7dc8b7b-8nt2f/);
  assert.equal(confirmations.length,0);
  await nav.getByRole('button',{name:'Monitor',exact:true}).click();
  await open();
  const picker=page.getByRole('combobox',{name:'Conversation',exact:true});
  assert.equal(await picker.inputValue(),'2');
  await card.getByRole('button',{name:'Simulate with agent'}).click();
  await card.getByText(/Demo simulation: would delete/).waitFor();
  assert.equal(confirmations.length,1);
  await picker.selectOption('1');
  await transcript.getByRole('heading',{name:'Namespace overview'}).waitFor();
  await picker.selectOption('2');
  assert.ok(await card.getByRole('button',{name:'Finished'}).isDisabled());
  if(process.env.ATLAS_TEST_LOCAL_OLLAMA_MODEL){
    // Pin the request to sample evidence, no credential, and the known local endpoint.
    await page.unroute('**/api/ai/chat?**');
    await page.route('**/api/ai/chat?**', route=>{
      const req=route.request(), data=req.postDataJSON();
      if(new URL(req.url()).searchParams.get('context')!=='__demo__' || req.headers()['authorization'] ||
        data.provider!=='ollama-local'||data.expectedBaseUrl!=='http://host.docker.internal:11434/api'||
        data.model!==process.env.ATLAS_TEST_LOCAL_OLLAMA_MODEL)return route.abort();
      return route.continue();
    });
    await config.click();
    await model.fill(process.env.ATLAS_TEST_LOCAL_OLLAMA_MODEL);
    await chat.click();
    await focus.selectOption({label:'Deployment / catalog'});
    await page.getByLabel('Your question').fill('What is the name of the selected Deployment? Answer with its name only.');
    const sent=page.waitForResponse(r=>r.url().includes('/api/ai/chat?'),{timeout:195000});
    await page.getByRole('button',{name:'Send',exact:true}).click();
    const result=await sent;
    assert.ok(result.ok(),`local inference failed: ${result.status()} ${await result.text()}`);
    const {reply}=await result.json();
    assert.ok(reply?.trim(),'empty local model response');
    await page.getByRole('log').getByRole('heading',{name:'Local Ollama'}).waitFor();
    console.log('PASS: real local Ollama inference with demo inventory, no API key.');
  }
  for(const theme of ['dark','light']){
    await page.getByLabel('Appearance').selectOption(theme);
    for (const width of [320,880,1460]){
      await page.setViewportSize({width,height:800});
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),`overflow at ${width}px`);
    }
  }
  assert.deepEqual(errors,[]);
  console.log('PASS: pinned masthead, bounded transcript, new chats and navigation, click-only demo mutation, receipts, providers, YAML review, mobile and desktop themes.');
} finally { await browser.close(); }
