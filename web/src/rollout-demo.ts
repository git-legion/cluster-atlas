export type DeployTarget = {
  uid: string;
  kind: 'Pod' | 'Deployment' | 'StatefulSet';
  name: string;
  namespace: string;
  simulated: boolean;
  desired?: number;
  containers?: string[];
  startedAt?: number;
};

type Named = { uid: string; name: string };
export type RolloutPod = Named & {
  ownerUID: string; nodeName: string; phase: string; ready: boolean; containers: string[]; runningContainers?: string[]; reason: string;
};
export type RolloutEvent = { uid: string; at: string; reason: string; subject: string; count: number; type: string };
export type RolloutSample = Pick<DeployTarget, 'uid' | 'kind' | 'name' | 'namespace'> & {
  observedAt: string; desired: number; ready: number; phase: string;
  replicaSets: Named[]; pods: RolloutPod[]; events: RolloutEvent[]; warnings: string[];
};

// Pure local projection: the demo clock survives a hidden tab or a remount. A
// large manifest still gets accurate counts without allocating a Pod per replica.
export function simulateRollout(target: DeployTarget, start: number, now: number): RolloutSample {
  const { uid, name, kind, namespace } = target;
  const age = Math.max(0, now - start);
  const scheduled = age >= 3000, complete = age >= 6000;
  const desired = kind === 'Pod' ? 1 : Math.max(0, Math.trunc(target.desired ?? 1));
  const phase = !desired && scheduled ? 'Scaled to zero' : complete ? 'Ready' : scheduled ? 'Scheduled' : 'Accepted';
  const count = Math.min(desired, 32);
  const replicaSets = kind === 'Deployment' && desired > 0 ? [{ uid: `${uid}:rs`, name: `${name}-demo` }] : [];
  const pods: RolloutPod[] = Array.from({ length: count }, (_, i) => ({
    uid: kind === 'Pod' ? uid : `${uid}:pod:${i}`,
    name: kind === 'Pod' ? name : kind === 'StatefulSet' ? `${name}-${i}` : `${name}-demo-${i + 1}`,
    ownerUID: kind === 'Pod' ? '' : replicaSets[0]?.uid ?? uid,
    nodeName: scheduled ? `demo-worker-${1 + i % 3}` : '',
    phase: complete ? 'Running' : 'Pending', ready: complete, containers: target.containers ?? [],
    reason: complete ? '' : scheduled ? 'ContainerCreating' : 'Pending scheduling',
  }));
  const event = (reason: string, subject: string, offset: number, id: string): RolloutEvent =>
    ({ uid: `${uid}:event:${id}`, at: new Date(start + offset).toISOString(), reason, subject, count: 1, type: 'Normal' });
  const events = [event('Accepted', `${kind}/${name}`, 0, 'accepted')];
  if (!desired && scheduled) events.push(event('ScaledToZero', `${kind}/${name}`, 3000, 'zero'));
  for (const pod of pods) {
    if (scheduled) events.push(event('Scheduled', `Pod/${pod.name}`, 3000, `scheduled:${pod.uid}`));
    if (complete) events.push(event('Ready', `Pod/${pod.name}`, 6000, `ready:${pod.uid}`));
  }
  return {
    uid, kind, name, namespace, observedAt: new Date(now).toISOString(), desired, ready: complete ? desired : 0,
    phase, replicaSets, pods, events,
    warnings: count < desired ? [`Illustrating ${count} of ${desired} simulated replicas.`] : [],
  };
}

export function simulatedTail(namespace: string, pod: RolloutPod, container: string): string {
  const source = `${namespace}/${pod.name}:${container}`;
  if (!pod.nodeName) return `[simulation] ${source} · awaiting scheduling; the container has not started.`;
  const assigned = `[simulation] ${source} · assigned to ${pod.nodeName}.`;
  return pod.ready ? `${assigned}\n[simulation] ${source} · container started and ready.` :
    `${assigned}\n[simulation] ${source} · preparing container.`;
}
