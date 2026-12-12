import { describe, expect, it } from 'vitest';
import { filterResources, GRAPH_LIMIT, graphSlice, makeIndex, relatedEvents, safeManifest, snapshotFrom, type Link, type Resource } from '../src/model';

const resource=(id:string,overrides:Partial<Resource>={}):Resource=>({id,apiVersion:'v1',kind:'Pod',name:id,namespace:'demo',status:'Ready',labels:{app:'cart'},manifest:{},...overrides});
const edge=(source:string,target:string):Link=>({id:`${source}_${target}`,source,target,relation:'selects',evidence:'spec.selector'});
describe('snapshot model',()=>{
  it('keeps bounded, closed graph slices and a fully searchable inventory',()=>{
    const nodes=Array.from({length:500},(_,i)=>resource(`n${i}`));
    const edges=nodes.slice(1).map(n=>edge('n0',n.id));
    const idx=makeIndex({nodes,edges,warnings:[],updatedAt:''});
    const matches=filterResources(idx,' APP=CART   ready ','Pod');
    expect(matches).toHaveLength(500);
    expect(filterResources(idx,'n499','Pod')).toHaveLength(1);
    for (const focus of [null,'n0','n499']){
      const slice=graphSlice(idx,matches,focus);
      expect(slice.nodes.length).toBeLessThanOrEqual(GRAPH_LIMIT);
      expect(slice.edges.every(e=>[e.source,e.target].every(id=>slice.nodes.some(n=>n.id===id)))).toBe(true);
      if(focus)expect(slice.nodes[0].id).toBe(focus);
    }
    expect(graphSlice(idx,matches,'n499').edges).toEqual([edge('n0','n499')]);
    expect(graphSlice(idx,filterResources(idx,'n499','Pod'),null).edges).toEqual([]);
  });
  it('matches events by UID or namespaced identity without conflating old resources',()=>{
    const pod=resource('cart',{manifest:{metadata:{uid:'current'}}});
    const event=(id:string,ref:object)=>resource(id,{kind:'Event',manifest:{regarding:ref}});
    const nodes=[pod,event('a',{uid:'current'}),event('b',{uid:'old',name:'cart',kind:'Pod',namespace:'demo'}),event('c',{name:'cart',kind:'Pod',namespace:'demo'}),event('d',{name:'cart',kind:'Pod',namespace:'other'})];
    expect(relatedEvents(pod,makeIndex({nodes,edges:[],warnings:[],updatedAt:''})).map(n=>n.id)).toEqual(['a','c']);
  });
  it('redacts sensitive nested values without modifying the source',()=>{
    const n=resource('n',{manifest:{metadata:{annotations:{'last-applied':'LEAK'},managedFields:[{}]},data:{key:'LEAK'},spec:{containers:[{env:[{name:'FOO',value:'LEAK'}],args:['LEAK'],image:'prod/app'}]},clientSecret:'LEAK'}});
    expect(JSON.stringify(safeManifest(n))).not.toMatch(/LEAK|managedFields/);
    expect(JSON.stringify(safeManifest(n))).toContain('prod/app');
    expect(n.manifest.clientSecret).toBe('LEAK');
  });
  it('rejects invalid snapshots and skips missing references',()=>{
    expect(()=>snapshotFrom({nodes:[]})).toThrow();
    expect(()=>snapshotFrom({nodes:[{}],edges:[]})).toThrow();
    const idx=makeIndex(snapshotFrom({nodes:[resource('a')],edges:[edge('a','deleted')],warnings:null}));
    expect(idx.edges).toHaveLength(0);
  });
});
