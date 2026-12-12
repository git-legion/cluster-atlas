import { cmp, object, type Resource } from './model';

export type ReadyState = 'ready' | 'notReady' | 'unknown';
export type CountRow = { key: string; label: string; count: number };

// Scope by the snapshot identity, not by a related Node, owner, or manifest label.
// In particular, a CRD named Pod doesn't have the core Pod status contract.
export function namespaceInsights(namespace: string, resources: Resource[]) {
  const readiness: Record<ReadyState, number> = { ready: 0, notReady: 0, unknown: 0 };
  const containerEvidence = { ready: 0, reported: 0 };
  const byNode = new Map<string, number>();
  const restarts: CountRow[] = [];
  let podCount = 0, withoutCondition = 0, unscheduled = 0, restartTotal = 0;
  for (const resource of resources) {
    if (!namespace || resource.namespace !== namespace || resource.apiVersion !== 'v1' || resource.kind !== 'Pod') continue;
    podCount++;
    const spec = object(resource.manifest.spec), status = object(resource.manifest.status);
    const conditions = Array.isArray(status.conditions) ? status.conditions.map(object) : [];
    const condition = conditions.find(c => c.type === 'Ready');
    readiness[condition?.status === 'True' ? 'ready' : condition?.status === 'False' ? 'notReady' : 'unknown']++;
    if (!condition) withoutCondition++;

    const node = typeof spec.nodeName === 'string' && spec.nodeName.trim();
    if (node) byNode.set(node, (byNode.get(node) ?? 0) + 1);
    else unscheduled++;

    let restartCount: number | undefined;
    for (const raw of Array.isArray(status.containerStatuses) ? status.containerStatuses : []) {
      const { ready, restartCount: count } = object(raw);
      if (!condition && typeof ready === 'boolean') {
        containerEvidence.reported++;
        if (ready) containerEvidence.ready++;
      }
      if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)
        restartCount = (restartCount ?? 0) + count;
    }
    if (restartCount !== undefined) {
      restarts.push({ key: resource.id, label: resource.name, count: restartCount });
      restartTotal += restartCount;
    }
  }
  const rank = (a: CountRow, b: CountRow) => b.count - a.count || cmp(a.label, b.label) || cmp(a.key, b.key);
  const placement = Array.from(byNode, ([label, count]) => ({ key: `node:${label}`, label, count })).sort(rank);
  return {
    podCount, readiness, withoutCondition, containerEvidence, placement, unscheduled,
    restarts: restarts.sort(rank), restartTotal,
  };
}

export type NamespaceInsights = ReturnType<typeof namespaceInsights>;
