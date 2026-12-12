import {describe,expect,it} from 'vitest';
import {example,parseWorkloads,type Kind} from '../src/deploy-manifests';

describe('YAML workload plans',()=>{
  const kinds:Kind[]=['Pod','Deployment','StatefulSet'];
  it('resolves every item before deployment and preserves its spec',()=>{
    const docs=kinds.map(k=>example(k,'')).join('\n---\n');
    const items=parseWorkloads('---\n'+docs+'\n---\n# comment','shop');
    expect(items.map(m=>[m.namespace,m.kind,m.desired,m.containers])).toEqual(kinds.map(k=>['shop',k,k==='Pod'?1:2,['web']]));
    expect(items[2].resource.spec).toMatchObject({serviceName:'atlas-statefulset'});
    expect(parseWorkloads(docs.replaceAll('  replicas: 2','  replicas: 0'),'shop')[1].desired).toBe(0);
    expect(parseWorkloads(example('Deployment','dev')+'---\n'+example('Deployment','prod'),'').map(m=>m.namespace)).toEqual(['dev','prod']);
  });
  it('resolves namespaces per document and checks duplicates after applying the fallback',()=>{
    const employee=example('Pod','employee-app'), omitted=example('Pod','');
    const docs=employee+'---\n'+omitted;
    for (const fallback of ['default','custom']) {
      const items=parseWorkloads(docs,fallback);
      expect(items.map(m=>[m.namespace,m.namespaceSource,m.resource.metadata])).toEqual([
        ['employee-app','YAML',{name:'atlas-pod',namespace:'employee-app'}],
        [fallback,'fallback',{name:'atlas-pod',namespace:fallback}],
      ]);
    }
    expect(()=>parseWorkloads(docs,'employee-app')).toThrow('Duplicate');
    expect(parseWorkloads(employee,'')[0].namespace).toBe('employee-app');
    expect(parseWorkloads(employee,'Bad_Unused_Fallback')[0].namespace).toBe('employee-app');
    expect(parseWorkloads('','')).toEqual([]);
    expect(()=>parseWorkloads(docs,'')).toThrow(/Document 2:.*fallback namespace/i);
  });
  it('only enforces a single target when requested, including when that target is empty',()=>{
    const employee=example('Deployment','employee-app'), unspecified=example('Pod','');
    const docs=unspecified+'---\n'+employee;
    expect(()=>parseWorkloads(docs,'default','single')).toThrow(/Document 2:.*employee-app.*default.*Use YAML namespaces/);
    expect(()=>parseWorkloads(employee,'','single')).toThrow(/required namespace/i);
    expect(parseWorkloads(docs,'employee-app','single').map(m=>[m.namespace,m.namespaceSource])).toEqual([
      ['employee-app','fallback'],['employee-app','YAML'],
    ]);
  });
  it('does not rewrite conflicting namespaces in Pod or claim templates',()=>{
    const stateful=example('StatefulSet','employee-app');
    const template=stateful.replace('    metadata:\n','    metadata:\n      namespace: other\n');
    const claim=stateful.replace('  replicas:', '  volumeClaimTemplates:\n    - metadata: { name: data, namespace: other }\n  replicas:');
    expect(()=>parseWorkloads(template,'default')).toThrow('spec.template.metadata.namespace');
    expect(()=>parseWorkloads(claim,'employee-app','single')).toThrow('spec.volumeClaimTemplates[0].metadata.namespace');
    expect(parseWorkloads(claim.replace('namespace: other','namespace: employee-app'),'default')).toHaveLength(1);
  });
  it('accepts a Deployment and its same-named Service without adding rollout fields to the Service',()=>{
    const service=example('Service','employee-app').replace('name: atlas-service','name: atlas-deployment');
    const items=parseWorkloads(example('Deployment','employee-app')+'---\n'+service,'default');
    expect(items.map(m=>[m.namespace,m.kind,m.name])).toEqual(['Deployment','Service'].map(k=>['employee-app',k,'atlas-deployment']));
    expect(items[1].resource.spec).toEqual({type:'ClusterIP',selector:{app:'atlas-deployment'},ports:[{port:80,targetPort:80}]});
    expect(items[1].containers).toBeUndefined();
    expect(()=>parseWorkloads(service+'---\n'+service,'default')).toThrow('Duplicate Service');
    expect(()=>parseWorkloads(service,'default','single')).toThrow(/does not match/);
    expect(()=>parseWorkloads(service.replace('port: 80','port: 65536'),'default')).toThrow('spec.ports');
    for(const spec of ['{type: ExternalName, externalName: example.org}','{clusterIP: None}']){
      const [m]=parseWorkloads(`apiVersion: v1\nkind: Service\nmetadata: {name: web}\nspec: ${spec}`,'shop');
      expect(m.resource.metadata).toEqual({name:'web',namespace:'shop'});
    }
  });
  it('rejects invalid batches without repairing explicitly invalid namespaces',()=>{
    const pod=example('Pod','shop');
    for (const [source,ns,why] of [
      [example('Pod',''),'BAD','fallback namespace'],
      ...['null','""','42','Bad_Name'].map(ns=>[pod.replace('namespace: shop',`namespace: ${ns}`),'default','metadata.namespace']),
      [pod+'---\n'+pod,'','Duplicate'],[pod+'---\n'+pod.replace('kind: Pod','kind: Secret'),'','Document 2: kind "Secret" is not supported'],
      [pod.replace('v1','apps/v1'),'','apiVersion'],[pod.replace('name: atlas-pod','name: atlas-pod\n  uid: existing'),'','metadata'],
      [pod.replace('name: atlas-pod','name: one\n  name: two'),'','unique'],
      [example('Deployment','shop').replace('replicas: 2','replicas: 9007199254740993'),'','integer'],
    ]) expect(()=>parseWorkloads(source,ns)).toThrow(why);
  });
});
