import { useMemo, type CSSProperties } from 'react';
import { ArrowUpRight, Layers3 } from 'lucide-react';
import { families, familyKeys, familyCounts, type Family, type Resource } from './model';
import { familyIcons } from './Inspector';

const examples:Record<Family,string> = {
  workload:'Pods, Deployments and controllers',network:'Services, endpoints and routes',
  config:'ConfigMaps, Secrets and policies',storage:'Volumes, claims and storage classes',
  access:'Service accounts, roles and bindings',insights:'Events and resource metrics',
  platform:'Namespaces, nodes and cluster APIs',other:'Additional discovered resource kinds',
};
type Props={resources:Resource[]; onChoose:(f:Family|'')=>void; selected?:Family|''; loaded:boolean; compact?:boolean};
export function ResourceCategories({resources,onChoose,selected,loaded,compact}:Props){
  const counts=useMemo(()=>familyCounts(resources),[resources]);
  return <section className={compact?'atlas-categories compact':'atlas-categories'} aria-label="Resource categories">
    {!compact&&<header><div><span className="home-kicker"><Layers3/>EXPLORE</span><h2>Browse resources</h2><p>Open a category in the namespace inventory.</p></div>
      <button type="button" className="home-subtle" onClick={()=>onChoose('')}>View all resources <ArrowUpRight/></button></header>}
    <div className="category-grid">
      {compact&&<button type="button" aria-pressed={selected===''} onClick={()=>onChoose('')}>All categories <b>{loaded?resources.length:'—'}</b></button>}
      {familyKeys.map(k=>{
        const Icon=familyIcons[k],meta=families[k];
        return <button type="button" key={k} aria-label={`${compact?'Filter':'Browse'} ${meta.label}`} onClick={()=>onChoose(k)}
          aria-pressed={compact?selected===k:undefined} style={{'--family':meta.color,'--family-light':meta.dark} as CSSProperties}>
          <Icon aria-hidden="true"/><span>{meta.label}{!compact&&<small>{examples[k]}</small>}</span><b>{loaded?counts[k]:'—'}</b>
        </button>;
      })}
    </div>
  </section>;
}
