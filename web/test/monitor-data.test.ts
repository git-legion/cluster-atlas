import { describe, expect, it } from 'vitest';
import { makeIndex, type Dict, type Resource } from '../src/model';
import { monitorIndex, monitorRow, tabFor } from '../src/monitor-data';

const versions: Record<string, string> = { PodMetrics: 'metrics.k8s.io/v1beta1', EndpointSlice: 'discovery.k8s.io/v1', Ingress: 'networking.k8s.io/v1', NetworkPolicy: 'networking.k8s.io/v1' };
const node = (kind: string, name: string, manifest: Dict = {}, namespace = 'one', labels = {}): Resource =>
  ({ id: `${kind}:${namespace}/${name}`, name, kind, manifest, namespace, labels, apiVersion: versions[kind] || 'v1', status: '' });
function describeNode(n: Resource, others: Resource[] = [], partial = false) {
  const row = monitorRow(n, monitorIndex(makeIndex({ nodes: [n, ...others], edges: [], warnings: [], updatedAt: '' })), partial);
  return { ...row, fields: Object.fromEntries(row.facts.map(f => [f.label, f.value])) };
}
describe('monitor inventory', () => {
  it('uses the Ready condition including Unknown, all reported restart counts, and matching per-container metrics', () => {
    const pod = node('Pod', 'p', {
      metadata: { creationTimestamp: '2026-03-01T10:00:00Z' },
      spec: { nodeName: 'worker', containers: [{ name: 'web', ports: [{ containerPort: 8080 }] }], initContainers: [{ name: 'init' }], ephemeralContainers: [{ name: 'debug' }] },
      status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'Unknown' }], containerStatuses: [{ ready: true, restartCount: 2 }],
        initContainerStatuses: [{ restartCount: 1 }], ephemeralContainerStatuses: [{ restartCount: 4 }] },
    });
    const metric = node('PodMetrics', 'p', { timestamp: '2026-03-01T10:01:00Z', containers: [{ name: 'web', usage: { cpu: '80m', memory: '32Mi' } }] });
    const result = describeNode(pod, [metric, node('PodMetrics', 'p', { containers: [{ usage: { cpu: '999' } }] }, 'two')]);
    expect(result.fields).toEqual({ Readiness: 'Unknown', Restarts: '7', Node: 'worker', Usage: 'web: 80m CPU · 32Mi memory' });
    expect(result.containers).toEqual(['web', 'init', 'debug']);
    expect(result.ports).toEqual([{ port: 8080, scheme: 'http' }]);
    metric.manifest.timestamp = '2026-03-01T09:00:00Z';
    expect(describeNode(pod, [metric]).fields.Usage).toBeUndefined();
    expect(describeNode(node('Pod', 'no-status')).fields).toMatchObject({ Readiness: 'Unknown', Restarts: 'Not reported' });
    expect(tabFor({ ...pod, apiVersion: 'custom.example/v1' })).toBeUndefined();
  });
  it('joins EndpointSlice entries by namespace/label and excludes stale owners, never matching pod selectors', () => {
    const svc = node('Service', 's', { metadata: { uid: 'new' }, spec: { type: 'ClusterIP', selector: { app: 'web' }, clusterIP: '10.0.0.1', ports: [{ port: 80 }] } });
    const label = { 'kubernetes.io/service-name': 's' };
    const endpoints = [{ addresses: ['10.0.1.1', '::2'], conditions: { ready: true } }, { conditions: { ready: false } }, { conditions: {} }, {}];
    const slice = node('EndpointSlice', 'not-the-service-name', { endpoints }, 'one', label);
    const others = [slice, node('EndpointSlice', 'second', { endpoints: [{ conditions: { ready: true } }] }, 'one', label),
      node('EndpointSlice', 'other', { endpoints }, 'two', label), node('EndpointSlice', 's', { endpoints }),
      node('EndpointSlice', 'old', { endpoints, metadata: { ownerReferences: [{ kind: 'Service', apiVersion: 'v1', name: 's', uid: 'old' }] } }, 'one', label),
      node('Pod', 'matches', {}, 'one', { app: 'web' })];
    const row = describeNode(svc, others);
    expect(row.fields).toMatchObject({ 'Cluster IP': '10.0.0.1', 'Endpoint readiness': '2/5 ready · 1 not ready · 2 unknown' });
    expect(row.links).toEqual([]);
    expect(describeNode(svc, others, true).fields['Endpoint readiness']).toContain('observed entries only');
    expect(describeNode(svc).fields['Endpoint readiness']).toBe('No endpoints observed');
    expect(describeNode(svc, [], true).fields['Endpoint readiness']).toContain('Unknown');
    expect(describeNode(svc, [{ ...slice, manifest: {} }]).fields['Endpoint readiness']).toContain('Unknown');
    expect(describeNode(slice).fields['Endpoint readiness']).toBe('1/4 ready · 1 not ready · 2 unknown');
  });
  it('shows policy types, rule counts and declared ports, not observed traffic', () => {
    const row = describeNode(node('NetworkPolicy', 'p', { spec: { egress: [{ to: [{ podSelector: {} }], ports: [{ protocol: 'UDP', port: 53 }] }], ingress: [] } }));
    expect(row.fields).toEqual({ 'Policy types': 'Ingress, Egress', 'Ingress rules': '0', 'Egress rules': '1' });
    expect(row.details[0].values[0]).toContain('53/UDP');
  });
});
describe('published links', () => {
  it('connects each hostless Ingress path to the correct Service only in its own namespace', () => {
    const ing=node('Ingress','front-door',{spec:{rules:[{http:{paths:[{path:'/',backend:{service:{name:'frontend'}}},{path:'/api',backend:{service:{name:'api'}}}]}}]},status:{loadBalancer:{ingress:[{ip:'192.0.2.8'}]}}});
    const svc=node('Service','frontend',{spec:{type:'ClusterIP'}});
    expect(describeNode(ing).links).toEqual(['http://192.0.2.8/','http://192.0.2.8/api']);
    expect(describeNode(svc,[ing]).links).toEqual(['http://192.0.2.8/']);
    expect(describeNode({...svc,namespace:'different'},[ing]).links).toEqual([]);
  });
  it('only links concrete HTTP ingress hosts and safe literal paths', () => {
    const paths = ['/', '/app', '//wrong.test/path', '/..', '/%2fother', '/a(.*)', '/\\example.test'];
    const rule = (host: string) => ({ host, http: { paths: paths.map(path => ({ path, backend: { service: { name: 'web', port: { name: 'http' } } } })) } });
    const spec = { tls: [{ hosts: ['*.example.test'] }], rules: ['api.example.test', '*.example.test', 'wrong.test:123', 'user@host', '127.1', 'x/b'].map(rule) };
    const ingress = node('Ingress', 'route', { spec, status: { loadBalancer: { ingress: [{ hostname: 'edge.example.test' }] } } });
    expect(describeNode(ingress).links).toEqual(['https://api.example.test/', 'https://api.example.test/app']);
    expect(describeNode(ingress).details[0].values).toContain('api.example.test/app → web:http');
    expect(describeNode({ ...ingress, manifest: { spec } }).links).toEqual([]);
  });
  it('only publishes declared HTTP(S) TCP ports on load balancer addresses', () => {
    const ports = [{ port: 443 }, { name: 'http-api', port: 8080 }, { name: 'dns', port: 53 }, { port: 21 }, { name: 'http', port: 80, protocol: 'UDP' },
      { name: 'http', port: 65536 }, { name: 'http', port: '80' }, { appProtocol: 'kubernetes.io/h2c', port: 9000 }];
    const make = (host: string, type = 'LoadBalancer') => describeNode(node('Service', 's', { spec: { type, clusterIP: '10.0.0.2', ports }, status: { loadBalancer: { ingress: [{ hostname: host }] } } }));
    expect(make('edge.example.test').links).toEqual(['https://edge.example.test/', 'http://edge.example.test:8080/']);
    expect(make('2001:db8::1').links).toEqual(['https://[2001:db8::1]/', 'http://[2001:db8::1]:8080/']);
    for (const host of ['foo@bar', 'bad.test:456', ':::', 'http://x', '//x', '127.01', 'bad.test?x', 'foo\\bar', '-x.test', 'bad.test#x', 'x\r\nx'])
      expect(make(host).links).toEqual([]);
    expect(make('edge.example.test', 'ClusterIP').links).toEqual([]);
  });
});
