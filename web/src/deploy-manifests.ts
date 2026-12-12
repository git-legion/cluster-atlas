import { isScalar, parseAllDocuments } from 'yaml';
import { object, type Dict } from './model';

export const MAX_YAML = 256 * 1024;
export const MAX_WORKLOADS = 16;
const dnsLabel = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/;
export const validNS = (s: string) => s.length <= 63 && dnsLabel.test(s);
export const versions = { Pod:'v1', Deployment:'apps/v1', StatefulSet:'apps/v1', Service:'v1' } as const;
export type ResourceKind = keyof typeof versions;
export type Kind = Exclude<ResourceKind,'Service'>;
function resourceKind(k:unknown): k is ResourceKind { return typeof k==='string' && Object.hasOwn(versions,k); }
export function workloadKind(k: unknown): k is Kind { return resourceKind(k) && k!=='Service'; }
type NamespaceMode = 'yaml' | 'single';
interface Destination { kind:ResourceKind; name:string; namespace:string; namespaceSource:'YAML'|'fallback'|null }
export interface Manifest extends Destination { resource:Dict; containers?:string[]; desired?:number }
interface Plan { destinations:Destination[]; items:Manifest[]; error:string }
const bytes = (s:string) => new TextEncoder().encode(s).length;

function namespaceProblem({kind,namespace}:Destination, spec:Dict, fallback:string, mode:NamespaceMode):string {
  if(mode==='single'){
    if(!validNS(fallback))return 'Enter a valid required namespace or select “Use YAML namespaces”.';
    if(namespace!==fallback)return `YAML namespace "${namespace}" does not match the required namespace "${fallback}". Select “Use YAML namespaces” to keep the YAML destinations.`;
  }
  if(!namespace)return 'Set metadata.namespace or enter a valid fallback namespace.';
  // Pod and claim templates belong to the workload namespace, not independent
  // destinations. The create API also checks their explicit metadata.namespace.
  if(kind==='Deployment'||kind==='StatefulSet'){
    const templates:[string,unknown][]=[['spec.template',spec.template]];
    if(kind==='StatefulSet' && Array.isArray(spec.volumeClaimTemplates)){
      spec.volumeClaimTemplates.forEach((claim,i)=>templates.push([`spec.volumeClaimTemplates[${i}]`,claim]));
    }
    for(const [path,template] of templates){
      const ns=object(object(template).metadata).namespace;
      if(ns!==undefined && ns!==namespace)return `${path}.metadata.namespace must match the workload namespace "${namespace}".`;
    }
  }
  return '';
}

export function planWorkloads(source:string, fallback:string, mode:NamespaceMode='yaml'):Plan {
  const plan:Plan={destinations:[],items:[],error:''};
  if (!source.trim()) return plan;
  if (bytes(source)>MAX_YAML) throw Error('Use up to 256 KiB of YAML per batch.');
  const docs=parseAllDocuments(source,{uniqueKeys:true,prettyErrors:false,intAsBigInt:true});
  const identities=new Set<string>();
  for (const [i,doc] of docs.entries()) {
    const reject=(why:string):never=>{throw Error(`Document ${i+1}: ${why}`);};
    if (doc.errors.length || doc.warnings.length) {
      const e=doc.errors[0]??doc.warnings[0];reject(e.message);
    }
    if (doc.contents===null || (isScalar(doc.contents) && doc.contents.value===null && doc.contents.source==='')) continue;
    let json:string;
    try {
      const value=doc.toJS({maxAliasCount:32});
      json=JSON.stringify(value,(_,v:unknown)=>{
        if(typeof v==='bigint'){
          const n=Number(v);
          if(!Number.isSafeInteger(n))throw Error('Quote large integer strings to preserve their value.');
          return n;
        }
        if(typeof v==='number'&&!Number.isFinite(v))throw Error('Non-finite numbers are not supported.');
        return v;
      });
    } catch (e) { throw Error(`Document ${i+1}: ${e instanceof Error?e.message:'Cannot convert YAML to Kubernetes JSON.'}`); }
    if(bytes(json)>MAX_YAML) reject('Expanded manifest exceeds 256 KiB.');
    const resource=object(JSON.parse(json)), kind=resource.kind;
    if (!resourceKind(kind)) throw Error(`Document ${i+1}: ${typeof kind==='string'?`kind "${kind.slice(0,100)}" is not supported`:'missing or invalid kind'}. Supported kinds: Pod, Deployment, StatefulSet and Service. No documents will be submitted.`);
    if (resource.apiVersion!==versions[kind]) reject(`${kind} requires apiVersion: ${versions[kind]}.`);
    const meta=object(resource.metadata), name=meta.name, declared=meta.namespace;
    if(typeof name!=='string'||name.length>253||!name.split('.').every(p=>dnsLabel.test(p))) throw Error(`Document ${i+1}: provide a valid metadata.name.`);
    if(declared!==undefined && (typeof declared!=='string'||!validNS(declared))) reject('Invalid metadata.namespace.');
    const namespace=typeof declared==='string'?declared:validNS(fallback)?fallback:'';
    const destination:Destination={kind,name,namespace,namespaceSource:declared!==undefined?'YAML':namespace?'fallback':null};
    plan.destinations.push(destination);
    if(plan.destinations.length>MAX_WORKLOADS)reject(`Use up to ${MAX_WORKLOADS} workloads per batch.`);
    if ('status' in resource || ['uid','resourceVersion','managedFields','creationTimestamp','generation','deletionTimestamp','generateName','deletionGracePeriodSeconds','selfLink','clusterName'].some(k=>Object.hasOwn(meta,k))) reject('Use a creation manifest, without status or server-assigned metadata.');
    const spec=object(resource.spec);
    let rollout:Pick<Manifest,'desired'|'containers'>={};
    if(kind==='Service'){
      if(!resource.spec||typeof resource.spec!=='object'||Array.isArray(resource.spec))reject('Provide a Service spec object.');
      const ports=spec.ports;
      if(ports!=null && (!Array.isArray(ports)||ports.some(p=>{
        const n=object(p).port; return typeof n!=='number'||!Number.isInteger(n)||n<1||n>65535;
      })))reject('Each Service spec.ports entry needs a port between 1 and 65535.');
      if(spec.type==='ExternalName'){
        if(typeof spec.externalName!=='string'||!spec.externalName.trim())reject('Provide spec.externalName for an ExternalName Service.');
      }else if(spec.clusterIP!=='None'&&(!Array.isArray(ports)||!ports.length))reject('Provide spec.ports for this Service.');
    }else{
      const pod=kind==='Pod'?spec:object(object(spec.template).spec);
      if(!Array.isArray(pod.containers)||!pod.containers.length)reject(`Define at least one container in ${kind==='Pod'?'spec':'spec.template.spec'}.containers.`);
      const containers=(pod.containers as unknown[]).map(c=>object(c).name);
      if(!containers.every(n=>typeof n==='string' && validNS(n)))reject('Each container needs a valid name.');
      const desired=kind==='Pod'?1:spec.replicas??1;
      if(typeof desired!=='number'||!Number.isSafeInteger(desired)||desired<0)throw Error(`Document ${i+1}: replicas must be a nonnegative integer.`);
      rollout={desired,containers:containers as string[]};
    }
    const problem=namespaceProblem(destination,spec,fallback,mode);
    if(problem){
      plan.error ||= `Document ${i+1}: ${problem}`;
      continue;
    }
    const id=JSON.stringify([namespace,kind,name]);
    if(identities.has(id))reject(`Duplicate ${kind} ${namespace}/${name}.`);
    identities.add(id);
    plan.items.push({...destination,resource:declared===undefined?{...resource,metadata:{...meta,namespace}}:resource,...rollout});
  }
  if(!plan.destinations.length)throw Error('No workload documents found.');
  // Keep the destination preview, but never offer a partial batch for creation.
  if(plan.error)plan.items=[];
  return plan;
}

export function parseWorkloads(source:string, fallback:string, mode:NamespaceMode='yaml'):Manifest[] {
  const plan=planWorkloads(source,fallback,mode);
  if(plan.error)throw Error(plan.error);
  return plan.items;
}

export function example(kind:ResourceKind, namespace:string) {
  const name=`atlas-${kind.toLowerCase()}`, metadata=`metadata:\n  name: ${name}${validNS(namespace)?`\n  namespace: ${namespace}`:''}\n`;
  if(kind==='Service')return `apiVersion: v1\nkind: Service\n${metadata}spec:\n  type: ClusterIP\n  selector:\n    app: atlas-deployment\n  ports:\n    - port: 80\n      targetPort: 80\n`;
  if(kind==='Pod')return `apiVersion: v1\nkind: Pod\n${metadata}spec:\n  containers:\n    - name: web\n      image: nginx:stable-alpine\n`;
  return `apiVersion: apps/v1\nkind: ${kind}\n${metadata}spec:\n${kind==='StatefulSet'?`  serviceName: ${name}\n`:''}  replicas: 2\n  selector:\n    matchLabels:\n      app: ${name}\n  template:\n    metadata:\n      labels:\n        app: ${name}\n    spec:\n      containers:\n        - name: web\n          image: nginx:stable-alpine\n`;
}
