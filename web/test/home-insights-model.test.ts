import { describe, expect, it } from 'vitest';
import { namespaceInsights } from '../src/home-insight-model';
import type { Dict, Resource } from '../src/model';

function pod(name: string, status: Dict = {}, spec: Dict = {}, overrides: Partial<Resource> = {}): Resource {
  return { id: name, name, namespace: 'shop', apiVersion: 'v1', kind: 'Pod', labels: {}, status: 'Running', manifest: { spec, status }, ...overrides };
}
const ready = (status: unknown) => [{ type: 'Ready', status }];

describe('namespace snapshot evidence', () => {
  it('uses core Pod identities only, never cluster references or a CRD named Pod', () => {
    const data = [
      pod('here'), pod('there', {}, {}, { namespace: 'elsewhere' }), pod('cluster', {}, {}, { namespace: '' }),
      pod('custom', {}, {}, { apiVersion: 'widgets.io/v1' }), pod('other-kind', {}, {}, { kind: 'Service' }),
    ];
    expect(namespaceInsights('shop', data).podCount).toBe(1);
    expect(namespaceInsights('', data).podCount).toBe(0);
    expect(namespaceInsights('missing', data).podCount).toBe(0);
  });

  it('does not confuse phase, container readiness, or other conditions with Pod readiness', () => {
    const states = (value: boolean) => [{ ready: value }];
    const data = namespaceInsights('shop', [
      pod('true', { phase: 'Pending', conditions: ready('True'), containerStatuses: states(false) }),
      pod('false', { phase: 'Running', conditions: ready('False'), containerStatuses: states(true) }),
      pod('indeterminate', { conditions: ready('Unknown'), containerStatuses: states(false) }),
      pod('unrecognized', { conditions: ready(false) }),
      pod('no-condition', { phase: 'Running', conditions: [{ type: 'ContainersReady', status: 'True' }], containerStatuses: [...states(true), ...states(false), { ready: 'true' }] }),
      pod('no-status'),
    ]);
    expect(data.readiness).toEqual({ ready: 1, notReady: 1, unknown: 4 });
    expect(data.withoutCondition).toBe(2);
    expect(data.containerEvidence).toEqual({ ready: 1, reported: 2 });
  });

  it('groups placement by explicit assignment and orders equal counts by node name', () => {
    const data = namespaceInsights('shop', [
      pod('a', { hostIP: '10.0.0.1' }), pod('b', {}, { nodeName: 'west' }), pod('c', {}, { nodeName: 'east' }),
      pod('d', {}, { nodeName: 'central' }), pod('e', {}, { nodeName: 'west' }), pod('f', {}, { nodeName: '' }),
    ]);
    expect(data.unscheduled).toBe(2);
    expect(data.placement.map(r => [r.label, r.count])).toEqual([['west', 2], ['central', 1], ['east', 1]]);
  });

  it('sums only valid reported app-container counters, ranks known zeros and never invents missing ones', () => {
    const data = namespaceInsights('shop', [
      pod('b', { containerStatuses: [{ restartCount: 2 }, { restartCount: 4 }, {}] }),
      pod('a', { containerStatuses: [{ restartCount: 6 }], initContainerStatuses: [{ restartCount: 22 }] }),
      pod('zero', { containerStatuses: [{ restartCount: 0 }] }),
      pod('no-count', { ephemeralContainerStatuses: [{ restartCount: 3 }], containerStatuses: [null, {}, ...[-1, 0.1, '3', Infinity, null].map(restartCount => ({ restartCount }))] }),
      pod('bad-shape', { conditions: { type: 'Ready', status: 'True' }, containerStatuses: {} }),
    ]);
    expect(data.restartTotal).toBe(12);
    expect(data.restarts.map(r => [r.label, r.count])).toEqual([['a', 6], ['b', 6], ['zero', 0]]);
  });
});
