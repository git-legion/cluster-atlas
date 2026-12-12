// Optional real-model contract check. Uses only the packaged demo and a named
// installed model at the standard local Ollama endpoint, never a live context.
import assert from 'node:assert/strict';
const origin='http://127.0.0.1:8080';
const model=process.env.ATLAS_TEST_LOCAL_OLLAMA_MODEL;
assert.ok(model && !/cloud/i.test(model),'Set ATLAS_TEST_LOCAL_OLLAMA_MODEL to an installed local model.');
const {providers}=await (await fetch(`${origin}/api/ai/providers`)).json();
const provider=providers.find(p=>p.id==='ollama-local');
assert.equal(provider?.baseUrl,'http://host.docker.internal:11434/api');
const post=(path,action,data)=>fetch(origin+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(185000),
  headers:{Origin:origin,'Content-Type':'application/json','X-Atlas-Action':action},body:JSON.stringify(data)});
for(const [operation,kind,name,question] of [
  ['create','ConfigMap','web-settings','Create a ConfigMap named web-settings in storefront with the data key LOG_LEVEL set to info.'],
  ['patch','Deployment','catalog','Scale the Deployment named catalog in the storefront namespace to 3 replicas.'],
]){
  const res=await post('/api/ai/chat?context=__demo__&namespace=storefront','ai',{provider:provider.id,expectedBaseUrl:provider.baseUrl,model,
    resourceId:'',messages:[{role:'user',content:question}]});
  const body=await res.json();
  assert.equal(res.status,200,body.error);
  assert.ok(body.action,body.actionError || `No ${operation} proposal: ${body.reply}`);
  assert.ok(body.reply.trim() && !body.reply.includes('```atlas-action'));
  const {id,context,namespace}=body.action;
  assert.deepEqual([context,namespace,body.action.demo,body.action.operation,body.action.kind,body.action.name],['__demo__','storefront',true,operation,kind,name]);
  if(operation==='patch')assert.equal(body.action.patch.spec.replicas,3);
  else assert.equal(body.action.object.data.LOG_LEVEL,'info');
  const result=await post('/api/ai/action','ai-action',{id,context,namespace});
  assert.equal(result.status,200);
  assert.equal((await result.json()).demo,true);
  console.log(`PASS: local ${model} proposed ${operation} ${kind}/${name}; simulated in Demo.`);
}
