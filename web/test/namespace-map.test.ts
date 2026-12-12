import { describe, it, expect } from 'vitest';
import { makeIndex, GRAPH_LIMIT, type Link, type Resource } from '../src/model';
import { namespaceCounts, namespaceGraph } from '../src/namespace-map';

const r = (kind:string, name:string, namespace='shop', apiVersion='v1'): Resource => ({
  id:`${apiVersion}/${kind}/${namespace}/${name}`, name, kind, namespace, apiVersion, labels:{}, status:'Ready', manifest:{},
});
const link = (a:Resource,b:Resource,relation:string):Link=>({id:`${a.id}-${b.id}`,source:a.id,target:b.id,relation,evidence:'test'});
const index = (nodes:Resource[],edges:Link[]=[])=>makeIndex({nodes,edges,warnings:[],updatedAt:''});

describe('namespace resource maps',()=>{
  it('distinguishes actual namespace objects and counts only resources within their namespace',()=>{
    const shop=r('Namespace','shop',''), empty=r('Namespace','empty',''), a=r('Pod','same'), b=r('Pod','same','stage');
    const cr=r('Namespace','not-a-namespace','shop','custom/v1'), fakePod=r('Pod','not-a-real-pod','shop','custom/v1');
    const ix=index([shop,empty,a,b,cr,fakePod,r('Service','svc')]);
    expect(ix.namespaces).toEqual(['empty','shop','stage']);
    const counts=namespaceCounts(ix.sorted);
    expect(counts.get('shop')).toMatchObject({total:4,pods:1,services:1});
    expect(counts.get('empty')?.total).toBe(0);
    expect(counts.get('stage')?.pods).toBe(1);
  });
  it('keeps the real namespace anchor, ownership chain and scoped resources without duplicating containment',()=>{
    const ns=r('Namespace','shop',''), dep=r('Deployment','web','shop','apps/v1'), rs=r('ReplicaSet','web-rs','shop','apps/v1'), pod=r('Pod','web-0'), other=r('Pod','web-0','stage');
    const ix=index([ns,dep,rs,pod,other], [link(ns,dep,'contains'),link(ns,rs,'contains'),link(ns,pod,'contains'),link(dep,rs,'owns'),link(rs,pod,'owns')]);
    const map=namespaceGraph(ix,ix.sorted,'shop',0,false);
    expect(map.nodes.map(n=>n.id)).toEqual([ns.id,dep.id,rs.id,pod.id]);
    expect(map.edges.map(e=>e.relation)).toEqual(['contains','owns','owns']);
    expect(namespaceGraph(ix,[pod],'shop',0,true).edges).toEqual([link(ns,pod,'contains')]);
    expect(namespaceGraph(ix,[],'shop',0,true).nodes).toHaveLength(0);
    expect(namespaceGraph(ix,[other],'stage',0,false).nodes).toEqual([other]);
  });
  it('exposes every member across bounded pages, including owner cycles and an empty namespace',()=>{
    const ns=r('Namespace','shop','');
    const pods=Array.from({length:GRAPH_LIMIT*3},(_,i)=>r('Pod',String(i)));
    const ix=index([ns,...pods],[...pods.map(n=>link(ns,n,'contains')),link(pods[0],pods[1],'owns'),link(pods[1],pods[0],'owns')]);
    const seen:string[]=[];
    const count=namespaceGraph(ix,ix.sorted,'shop',0,false).pages;
    for(let i=0;i<count;i++){
      const m=namespaceGraph(ix,ix.sorted,'shop',i,false);
      expect(m.nodes[0]).toBe(ns); expect(m.nodes.length).toBeLessThanOrEqual(GRAPH_LIMIT);
      seen.push(...m.nodes.slice(1).map(n=>n.id));
      expect(m.edges.every(e=>m.nodes.some(n=>n.id===e.source)&&m.nodes.some(n=>n.id===e.target))).toBe(true);
    }
    expect(new Set(seen).size).toBe(pods.length);
    expect(seen).toHaveLength(pods.length);
    expect(namespaceGraph(ix,[],'shop',5,false).nodes).toEqual([ns]);
    expect(namespaceGraph(ix,ix.sorted,'shop',500,false).current).toBe(count-1);
  });
});
