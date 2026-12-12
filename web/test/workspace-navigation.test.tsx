// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { families, familyKeys, familyCounts, type Resource } from '../src/model';
import { navGroups, viewFromLocation, views } from '../src/workspace-views';
import { ResourceCategories } from '../src/ResourceCategories';

afterEach(cleanup);
it('provides a default Home and exactly one navigable group for every workspace',()=>{
  expect(viewFromLocation('')).toBe('home');
  for(const name of ['bogus','constructor','__proto__'])expect(viewFromLocation(`?view=${name}`)).toBe('home');
  const items=navGroups.flatMap(g=>[...g.views]);
  expect(items.sort()).toEqual(Object.keys(views).sort());
  for(const name of items)expect(viewFromLocation(`?a=1&view=${name}`)).toBe(name);
});
it('counts and exposes every resource once including unfamiliar extension kinds',()=>{
  const kinds=['Pod','DaemonSet','NetworkPolicy','ConfigMap','CSIStorageCapacity','ClusterRole','Event','NodeMetrics','CustomResourceDefinition','FictionalOperatorTask'];
  const nodes=kinds.map((kind,i):Resource=>({kind,id:String(i),name:'item',namespace:'',apiVersion:'v1',status:'',labels:{},manifest:{}}));
  const counts=familyCounts(nodes);
  expect(counts).toEqual({workload:2,network:1,config:1,storage:1,access:1,insights:2,platform:1,other:1});
  const onChoose=vi.fn();
  render(<ResourceCategories loaded resources={nodes} onChoose={onChoose} compact selected="network"/>);
  for(const k of familyKeys){
    const b=screen.getByRole('button',{name:`Filter ${families[k].label}`});
    expect(b.getAttribute('aria-pressed')).toBe(String(k==='network'));
    fireEvent.click(b);expect(onChoose).toHaveBeenLastCalledWith(k);
  }
  fireEvent.click(screen.getByRole('button',{name:/All categories/}));expect(onChoose).toHaveBeenLastCalledWith('');
});
