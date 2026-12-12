import { useRef, useState } from 'react';
import { Bot, Check, Copy, Download, TerminalSquare } from 'lucide-react';
import './copilot-action.css';

export type CopilotActionPlan = {
  id: string; operation: 'create' | 'patch' | 'delete'; apiVersion: string; kind: string; resource: string;
  context: string; namespace: string; name: string; demo: boolean;
  object?: Record<string, unknown>; patch?: Record<string, unknown>; payloadText?: string;
};
export type CopilotActionStatus = { state: 'running' | 'done' | 'error'; message: string };

// Most commands work unchanged in PowerShell and sh. If a context contains
// shell metacharacters, the labeled POSIX form treats the entire name as data.
const shellArg = (s: string) => /^[A-Za-z0-9._:/@+-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'";
export function manualSteps(p: CopilotActionPlan) {
  const kubectl = `kubectl --context=${shellArg(p.demo ? '<your-context>' : p.context)}${p.namespace ? ` --namespace=${shellArg(p.namespace)}` : ''}`;
  const target = `${p.resource}/${p.name}`;
  const filename = p.operation === 'create' ? 'manifest.json' : 'patch.json';
  const command = p.operation === 'create' ? `${kubectl} create -f ${filename}` :
    p.operation === 'patch' ? `${kubectl} patch ${target} --type=merge --patch-file=${filename}` : `${kubectl} delete ${target}`;
  return { command, inspect: `${kubectl} get ${target} -o yaml`, filename };
}

export function CopilotActionCard({ plan, status, onStatus }: {
  plan: CopilotActionPlan; status?: CopilotActionStatus; onStatus: (value: CopilotActionStatus) => void;
}) {
  const submitted = useRef(false);
  const [copyState, setCopyState] = useState('');
  const { command, inspect, filename } = manualSteps(plan);
  // Use the lossless JSON from Atlas; JS numbers cannot represent all Kubernetes integers.
  const payload = plan.payloadText ?? JSON.stringify(plan.object ?? plan.patch, null, 2);
  async function run() {
    if (submitted.current || status) return;
    submitted.current = true;
    onStatus({state:'running', message:plan.demo ? 'Simulating…' : 'Submitting to Kubernetes…'});
    try {
      const response = await fetch('/api/ai/action', {method:'POST', mode:'same-origin', redirect:'error', credentials:'omit', cache:'no-store',
        headers:{'Content-Type':'application/json','X-Atlas-Action':'ai-action'},
        body: JSON.stringify({id:plan.id,context:plan.context,namespace:plan.namespace})});
      const result = await response.json();
      if (!response.ok) {
        onStatus({state:'error',message:typeof result?.error === 'string' ? result.error : `Atlas returned HTTP ${response.status}. Check the target before requesting a new plan.`});
      } else if (result?.demo === plan.demo && typeof result.message === 'string' && result.message.trim()) {
        onStatus({state:'done',message:result.message});
      } else throw new Error('Unconfirmed result');
    } catch {
      onStatus({state:'error',message:'The outcome could not be confirmed. Inspect the resource before requesting another plan.'});
    }
  }
  function download() {
    if (!payload) return;
    const url = URL.createObjectURL(new Blob([payload],{type:'application/json'}));
    const link = document.createElement('a');
    link.href=url; link.download=filename; link.click();
    window.setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  return <section className="copilot-action" aria-label="Proposed resource change">
    <header><span className="ai-kicker">{plan.demo ? 'Demo proposal' : 'Proposed change'}</span>
      <h4>{plan.operation === 'create' ? 'Create' : plan.operation === 'patch' ? 'Modify' : 'Delete'} {plan.kind} <code>{plan.name}</code></h4>
      <p>{plan.demo ? 'Demo context' : plan.context} · {plan.namespace ? `Namespace: ${plan.namespace}` : 'Cluster-scoped'} · {plan.apiVersion}</p>
    </header>
    <div><h5><TerminalSquare aria-hidden="true"/> Run manually</h5>
      {plan.demo && <p>These are example commands. Replace <code>&lt;your-context&gt;</code> only to target a real cluster.</p>}
      {plan.operation !== 'create' && <><p>Inspect the current object first:</p><pre tabIndex={0}><code>{inspect}</code></pre></>}
      {payload && <><p>{plan.operation === 'patch' ? 'Review the JSON merge patch (arrays are replaced).' : 'Review the manifest.'} Save it as <code>{filename}</code> to use the command below.</p>
        <pre className="copilot-payload" tabIndex={0}><code>{payload}</code></pre>
        <button type="button" onClick={download}><Download aria-hidden="true"/>Save {filename}</button></>}
      <pre tabIndex={0}><code>{command}</code></pre>
      <button type="button" onClick={async()=>{try{await navigator.clipboard.writeText(command);setCopyState('Copied.');}catch{setCopyState('Select and copy the command above.');}}}>
        <Copy aria-hidden="true"/>Copy command</button>
      <small role="status">{copyState}</small>
      {shellArg(plan.context)!==plan.context && !plan.demo && <small>Context quoting uses POSIX shell syntax.</small>}
    </div>
    <div><h5><Bot aria-hidden="true"/> Let the agent run it</h5>
      <p>{plan.demo ? 'Simulates this change without touching Kubernetes.' : 'Runs this one change using the selected Kubernetes context and its permissions.'}</p>
      <button className="ai-primary" type="button" disabled={!!status} onClick={run}>
        {status?.state === 'done' ? <Check aria-hidden="true"/> : <Bot aria-hidden="true"/>}
        {status ? status.state==='running' ? 'Working…' : status.state==='done' ? 'Finished' : 'Plan closed' : plan.demo ? 'Simulate with agent' : 'Run with agent'}
      </button>
      {status && <p role={status.state==='error'?'alert':'status'} className={`copilot-result ${status.state}`}>{status.message}</p>}
    </div>
  </section>;
}
