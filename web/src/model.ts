export type Dict = Record<string, unknown>;
export interface Resource {
  id: string; kind: string; apiVersion: string; name: string; namespace: string;
  status: string; labels: Record<string, string>; manifest: Dict;
}
export interface Link { id: string; source: string; target: string; relation: string; evidence: unknown }
type MissingRef = {from:string; name:string; kind:string; namespace:string; reason:string; evidence:string};
export interface Snapshot { nodes: Resource[]; edges: Link[]; unresolved?: MissingRef[]; warnings: string[]; updatedAt: string }
export const DEMO = '__demo__';
export const GRAPH_LIMIT = 48;
export const EDGE_LIMIT = 120;
export const PAGE_SIZE = 25;
export const families = {
  workload: { label: 'Workloads', color: '#70d4a9', dark: '#236e53', icon: 'box' },
  network: { label: 'Networking', color: '#81bbef', dark: '#346caa', icon: 'network' },
  config: { label: 'Configuration', color: '#bc9feb', dark: '#7955ac', icon: 'config' },
  storage: { label: 'Storage', color: '#e8b47a', dark: '#a46b2d', icon: 'storage' },
  access: { label: 'Access', color: '#eaa0bd', dark: '#a04d78', icon: 'access' },
  insights: { label: 'Events & metrics', color: '#80d4de', dark: '#276e78', icon: 'signal' },
  platform: { label: 'Platform', color: '#a1bcc5', dark: '#56737e', icon: 'platform' },
  other: { label: 'Extensions & other', color: '#baa7db', dark: '#685487', icon: 'extension' },
} as const;
export type Family = keyof typeof families;
export function family(kind: string): Family {
  if (/^(Pod|Deployment|StatefulSet|ReplicaSet|DaemonSet|Job|CronJob|ReplicationController|ControllerRevision|(?:Vertical|Horizontal)PodAutoscaler|PodDisruptionBudget|PodTemplate)$/i.test(kind)) return 'workload';
  if (/^(Service|Ingress|IngressClass|EndpointSlice|Endpoints|NetworkPolicy|Gateway|GatewayClass|.*Route|ReferenceGrant|IPAddress|ServiceCIDR)$/i.test(kind)) return 'network';
  if (/^(ConfigMap|Secret|LimitRange|ResourceQuota|(?:Validating|Mutating)(?:WebhookConfiguration|AdmissionPolicy(?:Binding)?))$/i.test(kind)) return 'config';
  if (/^(PersistentVolume(?:Claim)?|StorageClass|VolumeAttachment|VolumeSnapshot(?:Class|Content)?|CSIDriver|CSINode|CSIStorageCapacity|VolumeAttributesClass)$/i.test(kind)) return 'storage';
  if (/^(ServiceAccount|(?:Cluster)?Role(?:Binding)?|CertificateSigningRequest|ClusterTrustBundle)$/i.test(kind)) return 'access';
  if (/^(Event|PodMetrics|NodeMetrics|ComponentStatus)$/i.test(kind)) return 'insights';
  if (/^(Node|Namespace|Lease|LeaseCandidate|PriorityClass|RuntimeClass|APIService|CustomResourceDefinition|FlowSchema|PriorityLevelConfiguration|StorageVersion|StorageVersionMigration|ResourceSlice|ResourceClaim(?:Template)?|DeviceClass)$/i.test(kind)) return 'platform';
  return 'other';
}
export const familyKeys=Object.keys(families) as Family[];
export function familyCounts(resources:Resource[]) {
  const counts=Object.fromEntries(familyKeys.map(k=>[k,0])) as Record<Family,number>;
  for(const n of resources)counts[family(n.kind)]++;
  return counts;
}
export function attention(status: string) {
  return /fail|error|errimagepull|crash|oomkilled|backoff|deadlineexceeded|pending|warning|unhealthy|unknown|degrad|not.?ready|terminating|evicted|unavailable|unschedul|partial|offline|pressure|^false$/i.test(status);
}
export const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const order = (a: Resource, b: Resource) => cmp(a.namespace, b.namespace) || cmp(a.kind, b.kind) || cmp(a.name, b.name) || cmp(a.id, b.id);
export function makeIndex(snapshot: Snapshot) {
  const sorted = [...snapshot.nodes].sort(order);
  const byId = new Map(sorted.map(n => [n.id, n]));
  const neighbors = new Map<string, Link[]>();
  const incident = (key: string, edge: Link) => {
    const entries = neighbors.get(key);
    if (entries) entries.push(edge); else neighbors.set(key, [edge]);
  };
  const edges = snapshot.edges.filter(e => byId.has(e.source) && byId.has(e.target));
  for (const e of edges) {
    incident(e.source, e);
    if (e.target !== e.source) incident(e.target, e);
  }
  const search = new Map(sorted.map(n => [n.id, [n.name, n.kind, n.apiVersion, n.namespace, n.status, ...Object.entries(n.labels || {}).map(([k,v]) => `${k}=${v}`)].join(' ').toLowerCase()]));
  const namespaces = [...new Set(sorted.flatMap(n => [n.namespace, ...(n.apiVersion==='v1'&&!n.namespace&&n.kind==='Namespace' ? [n.name] : [])]).filter(Boolean))].sort();
  const kinds = [...new Set(sorted.map(n => n.kind))].sort();
  const missing=new Map<string,MissingRef[]>();
  for(const ref of snapshot.unresolved || []) {
    const group=missing.get(ref.from);
    if(group) group.push(ref); else missing.set(ref.from,[ref]);
  }
  return {sorted, byId, neighbors, edges, search, kinds, namespaces, missing};
}
export type Index = ReturnType<typeof makeIndex>;
export function filterResources(index: Index, query: string, kind: string) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return index.sorted.filter(n => (!kind || n.kind === kind) && terms.every(t => index.search.get(n.id)!.includes(t)));
}

// Keep the full inventory available to search. Only the canvas is bounded.
export function graphSlice(index: Index, matches: Resource[], focus: string | null) {
  const focusNode = focus ? index.byId.get(focus) : null;
  let candidates: Resource[];
  let eligibleEdges: Link[];
  if (focusNode) {
    eligibleEdges = index.neighbors.get(focusNode.id) || [];
    const ids = new Set(eligibleEdges.map(e => e.target === focusNode.id ? e.source : e.target));
    ids.delete(focusNode.id);
    candidates = [focusNode, ...[...ids].map(id => index.byId.get(id)!).sort(order)];
  } else {
    candidates = matches;
    const eligible = new Set(matches.map(n => n.id));
    eligibleEdges = index.edges.filter(e => eligible.has(e.source) && eligible.has(e.target));
  }
  let nodes = candidates.slice(0, GRAPH_LIMIT);
  if (!focusNode && candidates.length > GRAPH_LIMIT) {
    // Sample complete relationships so that a very large kind doesn't crowd out its peers.
    const ids = new Set<string>();
    for (const e of eligibleEdges) {
      if (ids.size >= GRAPH_LIMIT - 1) break;
      ids.add(e.source); ids.add(e.target);
    }
    for (const n of candidates) { if (ids.size >= GRAPH_LIMIT) break; ids.add(n.id); }
    nodes = [...ids].map(id => index.byId.get(id)!);
  }
  const shown = new Set(nodes.map(n => n.id));
  const edges = eligibleEdges.filter(e => shown.has(e.source) && shown.has(e.target)).slice(0, EDGE_LIMIT);
  return { nodes, edges, total: candidates.length, totalEdges: eligibleEdges.length };
}
export function object(x: unknown): Dict {
  return x !== null && typeof x === 'object' && !Array.isArray(x) ? x as Dict : {};
}
export function text(x: unknown, fallback = '') { return typeof x === 'string' || typeof x === 'number' ? String(x) : fallback; }
export function evidenceText(e: Link) {
  return typeof e.evidence === 'string' ? e.evidence : e.evidence == null ? '' : JSON.stringify(e.evidence, null, 2);
}
export function relatedEvents(n: Resource, index: Index) {
  const related = new Set((index.neighbors.get(n.id) || []).map(e => e.target === n.id ? e.source : e.target));
  const uid = text(object(n.manifest.metadata).uid);
  return index.sorted.filter(event => {
    if (event.kind !== 'Event' || event.id === n.id) return false;
    if (related.has(event.id)) return true;
    const ref = object(event.manifest.regarding || event.manifest.involvedObject);
    if (uid && ref.uid) return uid === ref.uid;
    const group=(v:string)=>v.includes('/')?v.split('/')[0]:'';
    return ref.name === n.name && ref.kind === n.kind && (ref.namespace || '') === (n.namespace || '') &&
      (!ref.apiVersion || !n.apiVersion || group(text(ref.apiVersion))===group(n.apiVersion));
  });
}

// Defense in depth: do not expose Kubernetes payloads, literal environment,
// annotations (which can contain full historical manifests) or credential fields.
export function safeManifest(n: Resource): Dict {
  const visit = (x: unknown, parent = ''): unknown => {
    if (Array.isArray(x)) return x.map(v => visit(v, parent));
    if (!x || typeof x !== 'object') return x;
    return Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'managedFields').map(([k,v]) => {
      const redact = /^(annotations|data|stringData|binaryData|command|args|httpHeaders|userData|clientKeyData|caBundle)$/i.test(k) ||
        /password|passwd|authorization|api[_-]?key|access[_-]?key|credential|private[_-]?key|token|client[_-]?secret|dockerconfig/i.test(k) ||
        (parent === 'env' && k === 'value');
      return [k, redact ? '[redacted]' : visit(v,k)];
    }));
  };
  return visit(n.manifest) as Dict;
}
export function snapshotFrom(value: unknown): Snapshot {
  const data = object(value);
  if (!Array.isArray(data.nodes) || !Array.isArray(data.edges)) throw Error('The server returned an invalid snapshot.');
  const nodes = data.nodes.map((raw: unknown): Resource => {
    const n = object(raw);
    if (typeof n.id !== 'string' || typeof n.kind !== 'string' || typeof n.name !== 'string') throw Error('A resource is missing its identity.');
    return {id:n.id, kind:n.kind, name:n.name, apiVersion:text(n.apiVersion), namespace:text(n.namespace), status:text(n.status), labels:Object.fromEntries(Object.entries(object(n.labels)).map(([k,v]) => [k,text(v)])), manifest:object(n.manifest)};
  });
  const edges = data.edges.map((raw: unknown): Link => {
    const e = object(raw);
    if (typeof e.id !== 'string' || typeof e.source !== 'string' || typeof e.target !== 'string') throw Error('A relationship is missing its endpoints.');
    return {id:e.id,source:e.source,target:e.target,relation:text(e.relation),evidence:e.evidence};
  });
  const unresolved=Array.isArray(data.unresolved)?data.unresolved.map((raw:unknown)=>{
    const r=object(raw);
    return {from:text(r.from),name:text(r.name),kind:text(r.kind),namespace:text(r.namespace),reason:text(r.reason),evidence:text(r.evidence)};
  }):[];
  return { nodes, edges, unresolved, updatedAt:text(data.updatedAt), warnings:Array.isArray(data.warnings) ? data.warnings.filter((w): w is string => typeof w === 'string') : [] };
}
