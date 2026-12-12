import { ArrowRight, Laptop, Network, TerminalSquare } from 'lucide-react';
import type { Step } from './playground-data';
import './command-route.css';

// These are client vantage points, not claimed distributed-tracing spans.
// The API server stays unobserved until a measured round trip reports HTTP.
export function CommandRoute({steps,running}:{steps:Step[];running:boolean}){
  const started=steps.some(s=>s.label==='kubectl process started'&&s.status==='ok');
  const requests=steps.filter(s=>/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) /.test(s.label));
  const last=requests.at(-1),code=last&&/\bHTTP ([1-5]\d\d)\b/.exec(last.detail)?.[1];
  const parts=[
    {label:'Browser',detail:'Command submitted',Icon:Laptop,tone:'ok'},
    {label:'Atlas / kubectl',detail:started?'Process started':'Start not reported',Icon:TerminalSquare,tone:started?'ok':'idle'},
    {label:'Kubernetes API server',detail:code?`HTTP ${code}${last?.durationMs!==undefined?` · ${last.durationMs} ms`:''}`:
      last?'No HTTP response':'No response observed',Icon:Network,tone:last?.status??'idle'},
  ];
  return <div className="cr-route" role="group" aria-label="Observed client to cluster route">
    {parts.map(({label,detail,Icon,tone},i)=><div className="cr-part" key={label}>
      {i>0&&<span className="cr-link" data-lit={i===1?started:!!last} data-running={running} aria-hidden="true"><ArrowRight/></span>}
      <div className="cr-station" data-tone={tone}><Icon aria-hidden="true"/><div><strong>{label}</strong><small>{detail}</small></div></div>
    </div>)}
  </div>;
}
