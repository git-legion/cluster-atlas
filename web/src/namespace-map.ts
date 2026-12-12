import { attention, cmp, EDGE_LIMIT, GRAPH_LIMIT, type Index, type Resource } from './model';

export const isNamespace = (n: Resource) => n.apiVersion === 'v1' && n.kind === 'Namespace' && !n.namespace;

export function namespaceCounts(resources: Resource[]) {
  const counts = new Map<string, { total: number; pods: number; services: number; attention: number }>();
  const entry = (ns: string) => {
    let c = counts.get(ns);
    if (!c) { c = { total: 0, pods: 0, services: 0, attention: 0 }; counts.set(ns, c); }
    return c;
  };
  for (const n of resources) {
    if (isNamespace(n)) entry(n.name); // empty but visible namespace
    if (!n.namespace) continue;
    const c = entry(n.namespace);
    c.total++;
    if (n.apiVersion === 'v1' && n.kind === 'Pod') { c.pods++; if (attention(n.status)) c.attention++; }
    if (n.apiVersion === 'v1' && n.kind === 'Service') c.services++;
  }
  return counts;
}

// Keep owner chains adjacent as the operator pages through a namespace. A real
// Namespace, when readable, anchors each page. Never synthesize a Namespace
// object or containment edge for an account that cannot list that object.
export function namespaceGraph(index: Index, matches: Resource[], ns: string, page: number, filtered: boolean) {
  const root = index.sorted.find(n => isNamespace(n) && n.name === ns);
  const members = matches.filter(n => n.namespace === ns);
  const ids = new Set(members.map(n => n.id));
  const children = new Map<string, string[]>(), owned = new Set<string>();
  const links = index.edges.filter(e => (e.relation === 'owns' && ids.has(e.source) ||
    e.relation === 'contains' && e.source === root?.id) && ids.has(e.target));
  for (const e of links) {
    if (e.relation !== 'owns') continue;
    let bucket = children.get(e.source);
    if (!bucket) { bucket = []; children.set(e.source, bucket); }
    bucket.push(e.target); owned.add(e.target);
  }
  for (const bucket of children.values()) bucket.sort(cmp);
  const ordered: Resource[] = [], seen = new Set<string>();
  // Iterative: an unusually deep or cyclic ownership graph still terminates.
  function visit(id: string) {
    const stack = [id];
    while (stack.length) {
      const current = stack.pop()!;
      if (seen.has(current)) continue;
      seen.add(current); ordered.push(index.byId.get(current)!);
      const kids = children.get(current);
      if (kids) for (let i=kids.length-1;i>=0;i--) stack.push(kids[i]);
    }
  }
  for (const n of members) if (!owned.has(n.id) && children.has(n.id)) visit(n.id);
  for (const n of members) if (!owned.has(n.id)) visit(n.id);
  for (const n of members) if (!seen.has(n.id)) visit(n.id);
  const anchor = root && (members.length > 0 || !filtered) ? root : null;
  const size = GRAPH_LIMIT - (anchor ? 1 : 0);
  const pages = Math.max(1, Math.ceil(ordered.length / size));
  const current = Math.max(0, Math.min(page, pages - 1));
  const slice = ordered.slice(current * size, (current + 1) * size);
  const nodes = anchor ? [anchor, ...slice] : slice;
  const visible = new Set(nodes.map(n => n.id));
  const onPage = links.filter(e => visible.has(e.source) && visible.has(e.target));
  const shownOwners = new Set(onPage.filter(e => e.relation === 'owns').map(e => e.target));
  const edges = onPage.filter(e => e.relation !== 'contains' || !shownOwners.has(e.target));
  const totalEdges = links.filter(e => e.relation !== 'contains' || !owned.has(e.target)).length;
  return { nodes, edges: edges.slice(0, EDGE_LIMIT), total: members.length + (anchor ? 1 : 0), totalEdges:Math.max(edges.length,totalEdges), pages, current };
}
