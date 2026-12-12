// Browser-only check of the shipped UI. Only static Atlas assets are fetched;
// all API traffic and speech recognition are simulated. No write can leave this page.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const origin='http://127.0.0.1:8080';
const browser=await chromium.launch({...(process.env.BROWSER_PATH?{executablePath:process.env.BROWSER_PATH}:{channel:'chrome'}),headless:true});
try {
  const page=await browser.newPage({viewport:{width:375,height:740},serviceWorkers:'block'});
  const errors=[],chats=[],clicks=[];
  page.on('pageerror',e=>errors.push(e.message));
  const plan={id:'fixture',context:'__demo__',namespace:'default',demo:true,kind:'Pod',resource:'pods',apiVersion:'v1',operation:'delete',name:'nginx-pod'};
  await page.route('**/*',route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==origin)return route.abort();
    if(!u.pathname.startsWith('/api/'))return req.method()==='GET'&&(u.pathname==='/'||u.pathname.startsWith('/assets/')||u.pathname==='/atlas.svg')?route.continue():route.abort();
    if(u.pathname==='/api/ai/providers')return route.fulfill({json:{providers:[{id:'ollama-local',name:'Local Ollama',baseUrl:'http://localhost:11434/api',requiresKey:false,model:'fixture'}]}});
    if(u.pathname==='/api/contexts')return route.fulfill({json:{contexts:[],demo:'__demo__'}});
    if(u.pathname==='/api/snapshot')return route.fulfill({json:{nodes:[],edges:[],warnings:[],updatedAt:'2026-01-02T03:04:05Z'}});
    if(u.pathname==='/api/stream')return route.fulfill({contentType:'text/event-stream',body:': demo\n\n'});
    if(u.pathname==='/api/ai/chat'){chats.push(req.postDataJSON());return route.fulfill({json:{reply:'Review this named Pod.',action:plan}});}
    if(u.pathname==='/api/ai/action'){clicks.push(req.postDataJSON());return route.fulfill({json:{message:'Simulated the named Pod deletion.',demo:true}});}
    return route.abort();
  });
  await page.addInitScript(()=>{
    window.speechCycles=[];
    window.SpeechRecognition=class {
      start(){window.speechCycles.push(this);}
      stop(){this.onend?.();}
      abort(){}
    };
  });
  await page.goto(origin+'/?view=ai',{waitUntil:'domcontentloaded'});
  await page.getByRole('button',{name:'Enable Cluster Copilot'}).click();
  const input=page.getByLabel('Your question'),nav=page.getByRole('navigation',{name:'Workspace views'});
  const say=words=>page.evaluate(words=>window.speechCycles.at(-1).onresult({resultIndex:0,results:[{isFinal:true,0:{transcript:words}}]}),words);
  await page.getByRole('button',{name:'Voice typing',exact:true}).click();
  await say('Delete pod nginx-pod');
  await page.evaluate(()=>window.speechCycles.at(-1).onend());
  await page.waitForFunction(()=>window.speechCycles.length===2);
  await say('in namespace default');
  await page.getByRole('button',{name:'Stop voice typing',exact:true}).click();
  assert.equal(await input.inputValue(),'Delete pod nginx-pod in namespace default');
  assert.equal(chats.length,0);
  await input.press('Enter');
  const card=page.getByRole('region',{name:'Proposed resource change'});
  const run=card.getByRole('button',{name:'Simulate with agent'});
  await run.waitFor();
  assert.equal(chats.length,1);assert.equal(clicks.length,0);
  assert.match(await card.innerText(),/--namespace=default delete pods\/nginx-pod/);
  await page.getByRole('button',{name:'New chat'}).click();
  await input.fill('My second chat draft');
  await nav.getByRole('button',{name:'Home',exact:true}).click();
  await nav.getByRole('button',{name:'Cluster Copilot',exact:true}).click();
  const picker=page.getByRole('combobox',{name:'Conversation',exact:true});
  await picker.waitFor();
  assert.equal(await picker.inputValue(),'2');assert.equal(await input.inputValue(),'My second chat draft');
  await picker.selectOption('1');await run.click();
  await card.getByText('Simulated the named Pod deletion.').waitFor();
  assert.deepEqual(clicks,[{id:plan.id,context:plan.context,namespace:plan.namespace}]);
  await picker.selectOption('2');await picker.selectOption('1');
  assert.ok(await card.getByRole('button',{name:'Finished'}).isDisabled());
  for(const [width,height] of [[320,568],[1380,940]]){
    await page.setViewportSize({width,height});
    const box=await input.boundingBox();
    assert.ok(box && box.y+box.height<=height && box.y>=0);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  }
  assert.deepEqual(errors,[]);
  console.log('PASS: continuous speech, manual stop, click-only action, history and draft across navigation, desktop and phone layouts.');
} finally { await browser.close(); }
