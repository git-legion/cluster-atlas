import { object, text, type Resource } from './model';
import type { Result, Step } from './playground-data';
import type { DeployTarget } from './rollout-demo';
import { parseDocument } from 'yaml';

type Kind=DeployTarget['kind'];
export type Subject={kind:Kind;name:string;namespace:string;uid?:string;created:boolean;earliest?:number;latest?:number};
const kinds:Record<Kind,{version:string;plural:string}>={Pod:{version:'v1',plural:'pods'},Deployment:{version:'apps/v1',plural:'deployments'},StatefulSet:{version:'apps/v1',plural:'statefulsets'}};
const nameOK=(s:string)=>s.length<=253&&/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(s);
const stamp=(step:Step)=>Date.parse(text(step.at));
const pathFor=(k:Kind,ns:string)=>`${k==='Pod'?'/api/v1':'/apis/apps/v1'}/namespaces/${ns}/${kinds[k].plural}`;
export function namedPodRead(command:string){
  return /^kubectl\s+(?:(?:--namespace(?:=|\s+)|-n(?:=|\s+)?)[a-z0-9-]+\s+)?get\s+(?:pod|pods|po)(?:\/|\s+)([a-z0-9][a-z0-9.-]*)(?=\s|$)/.exec(command.trim())?.[1];
}

// This selects a view, not a workload. Only the API response and resource
// identity below can attach a workload to that view.
export function workloadCommand(command:string){
  return /^kubectl\s+(?:(?:--namespace(?:=|\s+)|-n(?:=|\s+)?)[a-z0-9-]+\s+)?(run|create|apply|scale|patch|set|rollout(?=\s+(?:restart|resume|pause|undo)\b)|replace|label|annotate)\b/.exec(command.trim())?.[1];
}
export const isPreview=(command:string)=>/--dry-run(?![= ]none(?:\s|$))|--local\b/.test(command);

// Use evidence from the completed command, not the command text as a predicted
// outcome. A server-side dry run can return HTTP 201 and a plausible object.
export function workloadSubjects(command:string,result:Result,namespace:string):Subject[]{
  if(!result.ok||result.simulated||!namespace||isPreview(command)||/\bdry run\b/i.test(result.output))return [];
  const pod=namedPodRead(command);
  if(pod && nameOK(pod)){
    const read=result.steps.find(s=>s.label===`GET ${pathFor('Pod',namespace)}/${pod}` && s.status==='ok' && /\b200\b/.test(s.detail));
    if(read)return [{kind:'Pod',namespace,name:pod,created:false,latest:stamp(read)}];
  }
  if(!workloadCommand(command))return [];
  // User-defined formatters can print arbitrary names or UIDs: never use
  // that text to choose a workload or an exec target.
  if(/\b(?:go-template|template|jsonpath|custom-columns)(?:-as-json)?=/.test(command))return [];
  const rows:{kind:Kind;name:string;uid?:string}[]=[];
  try{
    const yaml=/(?:--output(?:=|\s+)|-o(?:=|\s*)?)["']?yaml["']?(?:\s|$)/.test(command);
    const obj=object(yaml?parseDocument(result.output).toJS({maxAliasCount:0}):JSON.parse(result.output));
    const arr=obj.kind==='List'&&Array.isArray(obj.items)?obj.items:[obj];
    for(const item of arr){
      const r=object(item),m=object(r.metadata);
      if(typeof r.kind==='string'&&Object.hasOwn(kinds,r.kind)&&r.apiVersion===kinds[r.kind as Kind].version&&m.namespace===namespace&&
        typeof m.name==='string'&&typeof m.uid==='string'&&m.uid)rows.push({kind:r.kind as Kind,name:m.name,uid:m.uid});
    }
  }catch{
    for(const line of result.output.split('\n')){
      const match=/^(pod|deployment(?:\.apps)?|statefulset(?:\.apps)?)\/([a-z0-9.-]+)(?: (?:created|configured|serverside-applied|patched|scaled|restarted|replaced|(?:image|env|resource requirements|serviceaccount) updated|labeled|annotated))?\s*$/.exec(line);
      if(match)rows.push({kind:match[1].startsWith('deployment')?'Deployment':match[1].startsWith('statefulset')?'StatefulSet':'Pod',name:match[2]});
    }
  }
  const refs=new Map<string,Subject>();
  for(const row of rows){
    if(!nameOK(row.name))continue;
    const base=pathFor(row.kind,namespace);
    const writes=result.steps.filter(step=>{
      if(step.status!=='ok')return false;
      if(step.label===`POST ${base}`)return /\b201\b/.test(step.detail);
      const [verb,path]=step.label.split(' ');
      return (verb==='PATCH'||verb==='PUT')&&(path===`${base}/${row.name}`||path===`${base}/${row.name}/scale`) && /\b20[01]\b/.test(step.detail);
    });
    if(!writes.length)continue;
    const exact=writes.filter(s=>!s.label.startsWith('POST '));
    const related=exact.length?exact:writes;
    const timed=related.filter(s=>Number.isFinite(stamp(s)));
    refs.set(`${row.kind}/${row.name}`,{...row,namespace,created:related.some(s=>/\b201\b/.test(s.detail)),
      earliest:timed.length?Math.min(...timed.map(s=>stamp(s)-(s.durationMs??0))):undefined,
      latest:timed.length?Math.max(...timed.map(stamp)):undefined});
  }
  return [...refs.values()];
}

export function matchWorkload(ref:Subject,resources:Resource[]):DeployTarget|undefined{
  if(ref.uid)return {kind:ref.kind,namespace:ref.namespace,name:ref.name,uid:ref.uid,simulated:false};
  const r=resources.find(r=>r.kind===ref.kind&&r.apiVersion===kinds[ref.kind].version&&r.name===ref.name&&r.namespace===ref.namespace);
  return matchIdentity(ref,object(r?.manifest.metadata));
}
export function matchIdentity(ref:Subject,m:Record<string,unknown>):DeployTarget|undefined{
  if(typeof m.uid!=='string'||!m.uid)return;
  const birth=Date.parse(text(m.creationTimestamp));
  if(ref.latest!==undefined && birth>ref.latest)return;
  if(ref.created){
    // Kubernetes serializes creationTimestamp at second precision. If we
    // cannot match the time window, don't attach a namesake to this create.
    if(!Number.isFinite(birth)||ref.earliest===undefined||ref.latest===undefined||birth+1000<ref.earliest)return;
  }
  return {kind:ref.kind,namespace:ref.namespace,name:ref.name,uid:m.uid,simulated:false};
}
