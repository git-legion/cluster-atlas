import { cmp, family, object, type Index, type Resource } from './model';
import { containers, isPod } from './playground-data';

export const categories = {
  pod: 'Pod logs', podEvent: 'Pod events', service: 'Service events', deployment: 'Deployment events',
  network: 'Networking events', workload: 'Workload events', other: 'Other events',
} as const;
export type Category = keyof typeof categories;
export const MAX_EVENTS = 150;
export const MAX_LOGS = 400;
export const MAX_LINE_CHARS = 2048;
export type Stream = { key: string; namespace: string; name: string; uid: string; container: string; owner: string };
export type LogRow = {
  id: string; category: Category; at: string; time: number; fraction: number; clock: string;
  namespace: string; source: string; message: string; identity: string; stream?: string; owner?: string;
};
const string = (x: unknown) => typeof x === 'string' ? x : '';
const uid = (r: Resource) => string(object(r.manifest.metadata).uid);
const group = (v: string) => v.includes('/') ? v.split('/')[0] : '';
const matchesEnvelope = (r: Resource) => {
  const m = object(r.manifest.metadata);
  return (!m.name || m.name === r.name) && (!m.namespace || m.namespace === r.namespace) &&
    (!r.manifest.kind || r.manifest.kind === r.kind) && (!r.manifest.apiVersion || r.manifest.apiVersion === r.apiVersion);
};
const controllers = new Map([
  ['apps', ['Deployment', 'ReplicaSet', 'StatefulSet', 'DaemonSet']], ['batch', ['Job', 'CronJob']], ['', ['ReplicationController']],
]);

function controllerName(pod: Resource, byUID: Map<string, Resource | null>) {
  let node = pod, owner = '';
  const visited = new Set([pod.id]);
  // Only an observed, same-namespace controller chain can supply this label.
  // Selectors, graph adjacency and shared name prefixes are not ownership.
  for (let depth = 0; depth < 8; depth++) {
    const raw = object(node.manifest.metadata).ownerReferences;
    const refs = Array.isArray(raw) ? raw.map(object).filter(r => r.controller === true) : [];
    if (refs.length !== 1) break;
    const ref = refs[0], parent = byUID.get(string(ref.uid)), api = string(ref.apiVersion);
    if (!parent || !api || !controllers.get(group(api))?.includes(parent.kind) || visited.has(parent.id) ||
      parent.namespace !== pod.namespace || parent.kind !== ref.kind || parent.name !== ref.name ||
      group(parent.apiVersion) !== group(api)) break;
    visited.add(parent.id); node = parent; owner = `${node.kind}/${node.name}`;
  }
  return owner;
}

// Keep the full fractional timestamp when interleaving busy streams. JS Dates
// alone would destroy ordering within the same millisecond.
const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.(\d{1,9}))?(?:Z|[+-]\d\d:\d\d)$/;
function instant(x: unknown) {
  const at = string(x), match = iso.exec(at);
  if (!match || at.startsWith('0001-01-01')) return null;
  const time = Date.parse(at);
  return Number.isFinite(time) ? { at, time, fraction: Number((match[1] || '').padEnd(9, '0')) } : null;
}
export const chronological = (a: LogRow, b: LogRow) => a.time - b.time || a.fraction - b.fraction;

// Each line remains attributed to its emitting container. A Service focus
// includes Pods referenced by its published endpoints, never selector guesses.
export function resourceLogFilter(index: Index, focus: Resource): (row: LogRow) => boolean {
  const identity=uid(focus), subject=`${focus.kind}/${focus.name}`, ns=focus.namespace;
  const backends=new Set<string>();
  const outgoing=(id:string)=> (index.neighbors.get(id) || []).filter(e=>e.source===id);
  if(focus.kind==='Service' && focus.apiVersion==='v1'){
    for (const edge of outgoing(focus.id)){
      if(edge.relation!=='has-endpoint-slice'&&edge.relation!=='has-endpoints')continue;
      for (const endpoint of outgoing(edge.target)){
        if(!['ready-endpoint','not-ready-endpoint','terminating-endpoint','unknown-readiness-endpoint'].includes(endpoint.relation))continue;
        const pod=index.byId.get(endpoint.target);
        if(pod&&isPod(pod)&&pod.namespace===ns&&uid(pod))backends.add(uid(pod));
      }
    }
  }
  return row=>{
    if(row.namespace!==(ns||'Cluster-scoped'))return false;
    if(row.category!=='pod')return row.source===subject && (!identity || !row.identity || row.identity===identity);
    if(isPod(focus))return !!identity && identity===row.identity;
    if(focus.kind==='Deployment' && focus.apiVersion==='apps/v1')return row.owner===subject;
    return backends.has(row.identity);
  };
}

function eventCategory(kind: string, version: string): Category {
  const g = group(version);
  if (kind === 'Pod' && !g) return 'podEvent';
  if (kind === 'Service' && !g) return 'service';
  if (kind === 'Deployment' && (!version || g === 'apps' || g === 'extensions')) return 'deployment';
  if (family(kind) === 'network' && ['', 'networking.k8s.io', 'gateway.networking.k8s.io', 'discovery.k8s.io', 'extensions'].includes(g)) return 'network';
  if (controllers.get(g)?.includes(kind) || (!version && family(kind) === 'workload')) return 'workload';
  return 'other';
}

export function logInventory(index: Pick<Index, 'sorted'>, namespace: string) {
  const nodes = namespace ? index.sorted.filter(r => r.namespace === namespace) : index.sorted;
  const byUID = new Map<string, Resource | null>();
  for (const n of nodes) {
    const id = uid(n);
    if (id && matchesEnvelope(n)) byUID.set(id, byUID.has(id) ? null : n);
  }
  const streams = new Map<string, Stream>(), eventMap = new Map<string, LogRow>();
  let skippedPods = 0, missingTime = 0, missingSubject = 0;
  for (const n of nodes) {
    const m = n.manifest;
    if (isPod(n)) {
      const id = uid(n), options = containers(n);
      if (!id || id.length > 128 || !n.name || !n.namespace || byUID.get(id) !== n || !options.length) { skippedPods++; continue; }
      const owner = controllerName(n, byUID);
      const status = object(m.status), restarts = new Map<string, number>();
      for (const key of ['containerStatuses', 'initContainerStatuses', 'ephemeralContainerStatuses']) {
        const list = status[key];
        if (Array.isArray(list)) for (const raw of list) {
          const s = object(raw);
          if (typeof s.restartCount === 'number') restarts.set(string(s.name), s.restartCount);
        }
      }
      for (const { name: container } of options) {
        const key = JSON.stringify([n.namespace, n.name, id, container, restarts.get(container) || 0]);
        streams.set(key, { key, namespace: n.namespace, name: n.name, uid: id, container, owner });
      }
    } else if (n.kind === 'Event' && (n.apiVersion === 'v1' || group(n.apiVersion) === 'events.k8s.io')) {
      const ref = object(m.regarding || m.involvedObject);
      const refNS = string(ref.namespace), kind = string(ref.kind), name = string(ref.name);
      if (!matchesEnvelope(n) || !kind || !name) { missingSubject++; continue; }
      if ((namespace && refNS !== namespace) || (refNS && refNS !== n.namespace)) continue;
      const series = object(m.series), meta = object(m.metadata);
      const clocks = [
        ['Event time', series.lastObservedTime], ['Event time', m.lastTimestamp], ['Event time', m.deprecatedLastTimestamp],
        ['Event time', m.eventTime], ['Event created', meta.creationTimestamp],
      ] as const;
      const clock = clocks.map(([label, at]) => ({ label, stamp: instant(at) })).find(c => c.stamp);
      if (!clock?.stamp) { missingTime++; continue; }
      const eventID = JSON.stringify([n.namespace, n.name, uid(n) || [meta.creationTimestamp, kind, name, refNS, ref.uid]]);
      // These are references *reported by the Event*, not a name-based join to
      // a current object. The subject may no longer exist (or may be recreated).
      const subjectUid = string(ref.uid), subject = byUID.get(subjectUid);
      const version = string(ref.apiVersion) || (subject?.kind === kind && subject.name === name && subject.namespace === refNS ? subject.apiVersion : '');
      const count = series.count ?? m.count ?? m.deprecatedCount;
      const row: LogRow = { id: eventID, category: eventCategory(kind, version), ...clock.stamp, clock: clock.label,
        namespace: refNS || 'Cluster-scoped', source: `${kind}/${name}`, identity: subjectUid,
        message: `${string(m.type) || 'Event'} · ${string(m.reason) || 'Reason not supplied'}${typeof count === 'number' && count > 1 ? ` · ${count} occurrences` : ''}` };
      const existing = eventMap.get(eventID);
      if (!existing || chronological(row, existing) >= 0) eventMap.set(eventID, row);
    }
  }
  const events = [...eventMap.values()].sort((a, b) => chronological(a, b) || cmp(a.id, b.id)).slice(-MAX_EVENTS);
  return { streams, events, skippedPods, missingTime, missingSubject, eventCount: eventMap.size };
}

const TAIL_LINES = 200, TAIL_CHARS = 65536;
// Retain compact signatures, not 64 KiB of text per indexed container. Two
// independent 32-bit lanes include the full (unclipped) line and timestamp.
function signatures(lines: string[]) {
  const out = new Uint32Array(lines.length * 2);
  lines.forEach((s, i) => {
    let a = 2166136261, b = 5381;
    for (let j = 0; j < s.length; j++) { const c = s.charCodeAt(j); a = Math.imul(a ^ c, 16777619); b = Math.imul(b, 33) ^ c; }
    out[2*i] = a; out[2*i+1] = b;
  });
  return out;
}
export function tailDelta(previous: Uint32Array | undefined, payload: string) {
  const split = payload.slice(-TAIL_CHARS).split(/\r?\n/);
  if (!split.at(-1)) split.pop(); // only the terminator, not legitimate empty lines
  const lines = split.slice(-TAIL_LINES), fingerprint = signatures(lines);
  let overlap = Math.min(previous?.length || 0, fingerprint.length) / 2;
  if (previous) for (; overlap > 0; overlap--) {
    let j = 0;
    while (j < overlap * 2 && previous[previous.length - overlap * 2 + j] === fingerprint[j]) j++;
    if (j === overlap * 2) break;
  }
  return { lines: lines.slice(overlap), fingerprint, gap: !!previous?.length && !!lines.length && !overlap,
    truncated: payload.length > TAIL_CHARS || split.length > TAIL_LINES };
}
export function podLine(raw: string, stream: Stream, readAt: string, ordinal: number): LogRow {
  const space = raw.indexOf(' '), stamp = space >= 0 ? instant(raw.slice(0, space)) : null;
  const message = stamp ? raw.slice(space + 1) : raw;
  return { id: `line-${ordinal}`, stream: stream.key, category: 'pod', ...(stamp || instant(readAt)!),
    clock: stamp ? 'Log time' : 'Read time', namespace: stream.namespace, identity: stream.uid,
    source: `Pod/${stream.name} · ${stream.container}`, owner: stream.owner,
    message: message.length > MAX_LINE_CHARS ? `${message.slice(0, MAX_LINE_CHARS)}… [line clipped]` : message || '(empty line)' };
}
