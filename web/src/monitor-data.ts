import { family, object, text, type Dict, type Index, type Resource } from './model';

export const monitorTabs = ['Pods', 'Services', 'Deployments', 'Network'] as const;
export type MonitorTab = typeof monitorTabs[number];
export type Scheme = 'http' | 'https';
export type PortChoice = { port: number; scheme: Scheme };
export type Fact = { label: string; value: string; tone?: 'good' | 'warning' };
export type Detail = { label: string; values: string[] };
export type Row = {
  node: Resource; identity: string; facts: Fact[]; details: Detail[];
  containers: string[]; ports: PortChoice[]; links: string[];
};

const rows = (v: unknown): Dict[] => Array.isArray(v) ? v.map(object) : [];
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
const unique = <T,>(v: T[]) => [...new Set(v)];
const group = (n: Resource) => n.apiVersion.includes('/') ? n.apiVersion.split('/')[0] : '';
const inGroup = (n: Resource, ...groups: string[]) => groups.includes(group(n));
const nsName = (n: Resource, name = n.name) => `${n.namespace}/${name}`;
const uid = (n: Resource) => text(object(n.manifest.metadata).uid);
const datum = (label: string, value: string, tone?: Fact['tone']): Fact => ({ label, value, tone });
const detail = (label: string, ...values: string[]): Detail => ({ label, values: values.filter(Boolean) });
const brief = (values: string[]) => values.length > 2 ? `${values.slice(0, 2).join(', ')} +${values.length - 2}` : values.join(', ');

export function tabFor(n: Resource): MonitorTab | undefined {
  if (n.kind === 'Pod' && inGroup(n, '')) return 'Pods';
  if (n.kind === 'Service' && inGroup(n, '')) return 'Services';
  if (n.kind === 'Deployment' && n.apiVersion === 'apps/v1') return 'Deployments';
  // Don't offer core workload reads for custom kinds of the same name.
  if (!['Pod', 'Service'].includes(n.kind) && family(n.kind) === 'network') return 'Network';
}

export function monitorIndex(index: Index) {
  const slices = new Map<string, Resource[]>(), metrics = new Map<string, Resource>();
  const serviceRoutes = new Map<string, Set<string>>();
  for (const n of index.sorted) {
    if(n.kind==='Ingress' && inGroup(n,'networking.k8s.io','extensions')){
      for(const {service,url} of ingressURLs(object(n.manifest.spec),object(n.manifest.status))){
        if(!service) continue;
        const key=nsName(n,service);
        if(!serviceRoutes.has(key)) serviceRoutes.set(key,new Set());
        serviceRoutes.get(key)!.add(url);
      }
    }
    if (n.kind === 'EndpointSlice' && inGroup(n, 'discovery.k8s.io')) {
      const service = n.labels['kubernetes.io/service-name'];
      if (!service) continue;
      const key = nsName(n, service);
      if (!slices.has(key)) slices.set(key, []);
      slices.get(key)!.push(n);
    }
    if (n.kind === 'PodMetrics' && inGroup(n, 'metrics.k8s.io')) metrics.set(nsName(n), n);
  }
  return { slices, metrics, serviceRoutes };
}
type Inventory = ReturnType<typeof monitorIndex>;

function endpoints(slices: Resource[], partial: boolean): string {
  let ready = 0, notReady = 0, unknown = 0, missing = false;
  for (const { manifest } of slices) {
    if (!Array.isArray(manifest.endpoints)) { missing = true; continue; }
    for (const e of rows(manifest.endpoints)) {
      const r = object(e.conditions).ready;
      if (r === true) ready++;
      else if (r === false) notReady++;
      else unknown++; // Nil is unspecified, not an observed Ready=True condition.
    }
  }
  const total = ready + notReady + unknown;
  if (!total) return partial || missing ? 'Unknown · limited inventory' : 'No endpoints observed';
  return [`${ready}/${total} ready`, notReady && `${notReady} not ready`, unknown && `${unknown} unknown`, (partial || missing) && 'observed entries only'].filter(Boolean).join(' · ');
}

const validPort = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535;
function schemeHint(p: Dict, port: number): Scheme | undefined {
  const app = text(p.appProtocol).toLowerCase();
  if (app) return app === 'http' || app === 'https' ? app : undefined;
  const name = text(p.name).toLowerCase();
  if (/^https(?:-|$)/.test(name)) return 'https';
  if (/^http(?:-|$)/.test(name)) return 'http';
  if (!name) return port === 443 ? 'https' : port === 80 ? 'http' : undefined;
}
function previewPorts(ports: Dict[], field: string): PortChoice[] {
  const choices = new Map<number, PortChoice>();
  for (const p of ports) {
    const port = p[field];
    if (validPort(port) && (p.protocol ?? 'TCP') === 'TCP' && !choices.has(port))
      choices.set(port, { port, scheme: schemeHint(p, port) ?? (port === 443 ? 'https' : 'http') });
  }
  return [...choices.values()].sort((a, b) => a.port - b.port);
}
function portLabel(p: Dict) {
  return `${text(p.port, 'unspecified')}/${text(p.protocol, 'TCP')}${p.name ? ` (${text(p.name)})` : ''}`;
}

// Host is data, never a URL or authority. Reject credentials, embedded ports,
// wildcard DNS, non-canonical IPv4 spellings and URL parser escape characters.
function hostName(raw: unknown) {
  if (typeof raw !== 'string' || !raw || raw.length > 253) return '';
  if (raw.includes(':')) {
    if (!/^(?:\[[a-f\d:.]+\]|[a-f\d:.]+)$/i.test(raw)) return '';
    try { return new URL(`http://${raw.startsWith('[') ? raw : `[${raw}]`}/`).hostname; } catch { return ''; }
  }
  const name = raw.toLowerCase();
  if (name.split('.').some(s => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))) return '';
  try { return new URL(`http://${name}/`).hostname === name ? name : ''; } catch { return ''; }
}
function publishedAddress(a: Dict) { return hostName(a.hostname) || hostName(a.ip); }
function tlsHost(host: string, pattern: string) {
  return host === pattern || (pattern.startsWith('*.') && host.includes('.') && host.slice(host.indexOf('.') + 1) === pattern.slice(2));
}
function pathForLink(path: unknown) {
  // Regexes, dot segments, escaped separators and network-path references are
  // valid things to *display* as ingress data, not unambiguous browser links.
  if (typeof path !== 'string' || !/^\/[a-z\d/._~-]*$/i.test(path) || path.includes('//') || path.split('/').some(s => s === '.' || s === '..')) return '';
  return path;
}

function ingressURLs(spec:Dict,status:Dict) {
  const addresses = rows(object(status.loadBalancer).ingress).map(publishedAddress).filter(Boolean);
  const tls = rows(spec.tls).flatMap(t=>strings(t.hosts)).map(h=>h.toLowerCase());
  const links:{url:string;service:string}[]=[];
  if(!addresses.length) return links;
  const emit=(path:unknown,host:string,b:Dict)=>{
    const literal=pathForLink(path);
    if(!literal) return;
    // A hostless rule accepts requests addressed to the load balancer itself.
    // Do not substitute that IP for a wildcard or invalid host constraint.
    const hosts=host?[hostName(host)].filter(Boolean):addresses;
    for(const h of hosts) links.push({service:text(object(b.service).name)||text(b.serviceName),url:`${tls.some(pattern=>tlsHost(h,pattern))?'https':'http'}://${h}${literal}`});
  };
  const rules=rows(spec.rules);
  for(const rule of rules) for(const p of rows(object(rule.http).paths)) emit(p.path,text(rule.host),object(p.backend));
  if(!rules.length&&(spec.defaultBackend||spec.backend)) emit('/','',object(spec.defaultBackend||spec.backend));
  return links;
}

function pod(row: Row, inv: Inventory, spec: Dict, status: Dict) {
  const n = row.node, conditions = rows(status.conditions);
  const ready = conditions.find(c => c.type === 'Ready')?.status;
  const readiness = ready === 'True' ? 'Ready' : ready === 'False' ? 'Not ready' : 'Unknown';
  const statuses = [status.containerStatuses, status.initContainerStatuses, status.ephemeralContainerStatuses].flatMap(rows);
  const restarts = statuses.length && statuses.every(c => Number.isSafeInteger(c.restartCount) && Number(c.restartCount) >= 0)
    ? String(statuses.reduce((sum, c) => sum + Number(c.restartCount), 0)) : 'Not reported';
  const declared = [spec.containers, spec.initContainers, spec.ephemeralContainers].flatMap(rows);
  row.containers = unique([...declared, ...statuses].map(c => text(c.name)).filter(Boolean));
  row.ports = previewPorts(declared.flatMap(c => rows(c.ports)), 'containerPort');
  row.facts.push(datum('Readiness', readiness, ready === 'True' ? 'good' : 'warning'), datum('Restarts', restarts), datum('Node', text(spec.nodeName, 'Not assigned')));
  const metric = inv.metrics.get(nsName(n));
  const observed = Date.parse(text(metric?.manifest.timestamp)), created = Date.parse(text(object(n.manifest.metadata).creationTimestamp));
  const usage = !metric || observed < created ? [] : rows(metric.manifest.containers).flatMap(c => {
    const u = object(c.usage), values = [u.cpu != null && `${text(u.cpu)} CPU`, u.memory != null && `${text(u.memory)} memory`].filter(Boolean);
    return values.length ? [`${text(c.name, 'Container')}: ${values.join(' · ')}`] : [];
  });
  if (usage.length) row.facts.push(datum('Usage', brief(usage)));
  row.details.push(detail('Conditions', ...conditions.map(c => `${text(c.type, 'Condition')}: ${text(c.status, 'Unknown')}${c.reason ? ` · ${text(c.reason)}` : ''}`)),
    detail('Containers', ...row.containers), detail('Pod IP', text(status.podIP)),
    detail('Resource metrics', ...usage, ...(usage.length && metric?.manifest.timestamp ? [`Sample: ${text(metric.manifest.timestamp)}`] : [])));
}

function service(row: Row, inv: Inventory, spec: Dict, status: Dict, partial: boolean) {
  const n = row.node, type = text(spec.type, 'Not reported'), ports = rows(spec.ports);
  const slices = (inv.slices.get(nsName(n)) || []).filter(slice => {
    const owner = rows(object(slice.manifest.metadata).ownerReferences).find(r => r.kind === 'Service' && r.apiVersion === 'v1');
    return !owner || ((!owner.name || owner.name === n.name) && (!owner.uid || !uid(n) || owner.uid === uid(n)));
  });
  const ips = strings(spec.clusterIPs);
  if (!ips.length && spec.clusterIP) ips.push(text(spec.clusterIP));
  const portLabels = ports.map(portLabel);
  row.facts.push(datum('Type', type), datum('Cluster IP', ips.join(', ') || 'Not reported'), datum('Declared ports', brief(portLabels) || 'None reported'),
    datum('Endpoint readiness', type === 'ExternalName' && !slices.length ? 'Not applicable · DNS alias' : endpoints(slices, partial)));
  row.ports = previewPorts(ports, 'port');
  row.details.push(detail('Service ports', ...ports.map(p => `${portLabel(p)}${p.targetPort ? ` → ${text(p.targetPort)}` : ''}${p.nodePort ? ` · node port ${text(p.nodePort)}` : ''}`)),
    detail('EndpointSlices', ...(slices.length ? slices.map(s => s.name) : ['None observed'])), detail('DNS alias', text(spec.externalName)));
  row.links.push(...(inv.serviceRoutes.get(nsName(n)) || []));
  if (type !== 'LoadBalancer') return;
  const addresses = rows(object(status.loadBalancer).ingress);
  row.details.push(detail('Load balancer addresses', ...addresses.map(a => text(a.hostname) || text(a.ip))));
  for (const a of addresses) {
    const host = publishedAddress(a);
    if (!host) continue;
    for (const p of ports) {
      const num = p.port;
      if (!validPort(num) || (p.protocol ?? 'TCP') !== 'TCP') continue;
      if (Array.isArray(a.ports) && !rows(a.ports).some(o => o.port === num && (o.protocol ?? 'TCP') === 'TCP' && !o.error)) continue;
      const scheme = schemeHint(p, num);
      if (scheme) row.links.push(new URL(`${scheme}://${host}:${num}/`).href);
    }
  }
}

function backendLabel(b: Dict) {
  const s = object(b.service), port = object(s.port);
  const name = text(s.name) || text(b.serviceName), p = text(port.name) || text(port.number) || text(b.servicePort);
  if (name) return `${name}${p ? `:${p}` : ''}`;
  const ref = object(b.resource);
  return ref.name ? `${text(ref.kind, 'Resource')}/${text(ref.name)}` : 'backend not reported';
}
function ingress(row: Row, spec: Dict, status: Dict) {
  const addresses = rows(object(status.loadBalancer).ingress).map(publishedAddress).filter(Boolean);
  row.links.push(...ingressURLs(spec,status).map(route=>route.url));
  const hosts: string[] = [], routes: string[] = [];
  for (const rule of rows(spec.rules)) {
    const host = text(rule.host);
    hosts.push(host || 'Any host');
    for (const p of rows(object(rule.http).paths)) {
      const path = text(p.path);
      routes.push(`${host || '*'}${path || ' (unspecified path)'} → ${backendLabel(object(p.backend))}${p.pathType ? ` · ${text(p.pathType)}` : ''}`);
    }
  }
  if (spec.defaultBackend || spec.backend) routes.push(`Default → ${backendLabel(object(spec.defaultBackend || spec.backend))}`);
  row.facts.push(datum('Hosts', brief(unique(hosts)) || 'None reported'), datum('Routes', String(routes.length)), datum('Ingress class', text(spec.ingressClassName, 'Not reported')));
  row.details.push(detail('Configured routes', ...routes), detail('Load balancer addresses', ...addresses));
}

const ruleCount = (v: unknown) => Array.isArray(v) ? v.length : 0;
function selectorLabel(raw: unknown) {
  if (typeof raw === 'string') return raw;
  const selector = object(raw);
  const clauses = Object.entries(object(selector.matchLabels)).map(([key, value]) => `${key}=${text(value)}`);
  clauses.push(...rows(selector.matchExpressions).map(e => `${text(e.key)} ${text(e.operator)} ${strings(e.values).join(',')}`.trim()));
  return clauses.join(' AND ') || 'all';
}
function peerLabel(peer: Dict) {
  const selectors: string[] = [];
  if (peer.namespaceSelector !== undefined) selectors.push(`namespaces: ${selectorLabel(peer.namespaceSelector)}`);
  if (peer.podSelector !== undefined) selectors.push(`pods: ${selectorLabel(peer.podSelector)}`);
  const block = object(peer.ipBlock);
  if (block.cidr) selectors.push(`${text(block.cidr)}${strings(block.except).length ? ` except ${strings(block.except).join(', ')}` : ''}`);
  return selectors.join(' AND ') || 'peer not specified';
}
function policy(row: Row, spec: Dict) {
  // Kubernetes defaults: Ingress always, Egress also if the policy has egress rules.
  const types = strings(spec.policyTypes);
  if (!types.length && Object.keys(spec).length) types.push('Ingress', ...(ruleCount(spec.egress) ? ['Egress'] : []));
  row.facts.push(datum('Policy types', types.join(', ') || 'Not reported'));
  if (spec.podSelector !== undefined) row.details.push(detail('Selected pods', selectorLabel(spec.podSelector)));
  for (const [direction, peerKey] of [['Ingress', 'from'], ['Egress', 'to']]) {
    const rules = rows(spec[direction.toLowerCase()]);
    row.facts.push(datum(`${direction} rules`, !types.length ? 'Not reported' : types.includes(direction) ? String(rules.length) : 'Not selected'));
    if (rules.length) row.details.push(detail(`${direction} rules`, ...rules.map((r, i) => {
      const peers = rows(r[peerKey]).map(peerLabel), ports = rows(r.ports);
      return `Rule ${i + 1} · ${peers.length ? peers.join(' OR ') : 'all peers'} · ${ports.length ? ports.map(p => `${text(p.port, 'all ports')}${p.endPort ? `–${text(p.endPort)}` : ''}/${text(p.protocol, 'TCP')}`).join(', ') : 'all ports'}`;
    })));
  }
}

export function monitorRow(node: Resource, inv: Inventory, partial = false): Row {
  const m = node.manifest, spec = object(m.spec), status = object(m.status), meta = object(m.metadata);
  const row: Row = { node, identity: JSON.stringify([node.id, node.namespace, node.name, uid(node), meta.creationTimestamp]), facts: [], details: [], containers: [], ports: [], links: [] };
  if (tabFor(node) === 'Pods') pod(row, inv, spec, status);
  else if (tabFor(node) === 'Deployments') {
    const replicas = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : 'Not reported';
    row.facts.push(datum('Desired replicas', replicas(spec.replicas)), datum('Ready replicas', replicas(status.readyReplicas)), datum('Available replicas', replicas(status.availableReplicas)));
    row.details.push(detail('Conditions', ...rows(status.conditions).map(c=>`${text(c.type)}: ${text(c.status)}${c.reason ? ` · ${text(c.reason)}` : ''}`)));
  }
  else if (tabFor(node) === 'Services') service(row, inv, spec, status, partial);
  else if (node.kind === 'Ingress' && inGroup(node, 'networking.k8s.io', 'extensions')) ingress(row, spec, status);
  else if (node.kind === 'NetworkPolicy' && inGroup(node, 'networking.k8s.io')) policy(row, spec);
  else if (node.kind === 'EndpointSlice' && inGroup(node, 'discovery.k8s.io')) {
    row.facts.push(datum('Endpoint readiness', endpoints([node], false)), datum('Ports', brief(rows(m.ports).map(portLabel)) || 'None reported'), datum('Service', node.labels['kubernetes.io/service-name'] || 'Not reported'));
    row.details.push(detail('Address type', text(m.addressType)), detail('Slice ports', ...rows(m.ports).map(portLabel)),
      detail('Endpoints', ...rows(m.endpoints).map(e => {
        const c = object(e.conditions);
        return `${strings(e.addresses).join(', ') || 'Address not reported'} · ${c.ready === true ? 'Ready' : c.ready === false ? 'Not ready' : 'Readiness unknown'}${c.terminating === true ? ' · terminating' : ''}`;
      })));
  } else row.facts.push(datum('API version', node.apiVersion || 'Not reported'));
  row.details = row.details.filter(d => d.values.length);
  row.links = unique(row.links);
  return row;
}
