import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as MapKeyEvent } from 'react';
import cytoscape, { type Core, type Position, type StylesheetJson } from 'cytoscape';
import { Crosshair, Focus, Maximize, Minus, Plus, ScanLine, Shrink } from 'lucide-react';
import { attention, families, family, object, text, type Link, type Resource } from './model';
import { bindZoom, fitElements, MAX_ZOOM, MIN_ZOOM, ZOOM_STEP, type ZoomCamera } from './topologyZoom';
import './topologyZoom.css';

const paths = {
  box:'<path d="m3.7 7.3 8.3-4.7 8.3 4.7v9.4L12 21.4l-8.3-4.7zM4 7.5l8 4.6 8-4.6M12 12v9"/>',
  network:'<rect x="9" y="2.6" width="6" height="6" rx="1"/><rect x="2.5" y="15.5" width="6" height="6" rx="1"/><rect x="15.5" y="15.5" width="6" height="6" rx="1"/><path d="M12 9v3H5.5v3m6.5-3h6.5v3"/>',
  config:'<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8m-8 4h8m-8 4h5"/>',
  storage:'<ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v13c0 4 16 4 16 0v-13M4 12c0 4 16 4 16 0"/>',
  access:'<path d="m12 2.5 8 3.2v6.2c0 5-4 8.2-8 10-4-1.8-8-5-8-10V5.7zM9 12l2 2 4-5"/>',
  signal:'<path d="M2 12h5l3-7 4 14 3-7h5"/>',
  extension:'<path d="M9 4H7a2 2 0 0 0-2 2v3c0 2-1 3-3 3 2 0 3 1 3 3v3a2 2 0 0 0 2 2h2m6-16h2a2 2 0 0 1 2 2v3c0 2 1 3 3 3-2 0-3 1-3 3v3a2 2 0 0 1-2 2h-2"/>',
  platform:'<path d="m12 3 9 5-9 5-9-5zm-9 9 9 5 9-5m-18 4 9 5 9-5"/>'
};
function iconUrl(key:keyof typeof paths, color:string) {
  return `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths[key]}</svg>`)}`;
}
const icons = Object.fromEntries(Object.entries(families).map(([k,f]) => [k,[iconUrl(f.icon,f.dark),iconUrl(f.icon,f.color)]]));
function styles(dark:boolean): StylesheetJson {
  const accent = dark ? '#b7ffc2' : '#257850';
  return [
    {selector:'node',style:{
      'width':36,'height':36, 'shape':'round-rectangle','corner-radius':'9px',
      'background-color':dark ? '#202e32' : '#f6fbf7',
      'border-color':'data(color)', 'border-width':1.6,
      'background-image':'data(icon)', 'background-width':23, 'background-height':23,
      'background-fit':'none','label':'data(label)','font-family':'Segoe UI, system-ui, sans-serif',
      'font-size':11,'font-weight':600,'color':dark?'#d7e8e4':'#25443b','text-valign':'bottom','text-margin-y':5,
      'text-wrap':'wrap','text-max-width':'175px','text-background-color':dark?'#141e22':'#eff4ee',
      'text-background-opacity':0.92,'text-background-padding':'1.5px','min-zoomed-font-size':5,
    }},
    {selector:'edge',style:{'width':1.45,'line-color':dark?'#486268':'#a0b7ad','target-arrow-color':dark?'#607c7f':'#8ba69a',
      'target-arrow-shape':'triangle','arrow-scale':0.7,'curve-style':'bezier','control-point-step-size':30,'opacity':0.8}},
    {selector:'node.alert',style:{'border-style':'double','border-width':3.7}},
    {selector:'node.changed',style:{'underlay-color':accent,'underlay-opacity':0.27,'underlay-padding':9}},
    {selector:'node.picked',style:{'border-color':accent,'border-width':3,'underlay-color':accent,'underlay-opacity':0.21,'underlay-padding':7,'z-index':50}},
    {selector:'edge.incident, edge.picked, edge.changed',style:{'line-color':accent,'target-arrow-color':accent,'width':2.6,'opacity':1,'z-index':20}},
    {selector:'edge.focuswire, edge.picked',style:{label:'data(relation)','font-family':'Segoe UI, system-ui, sans-serif','font-size':9,
      'color':dark?'#c3d6c9':'#356147','text-rotation':'autorotate','text-background-color':dark?'#1b2b29':'#edf5ed',
      'text-background-opacity':1,'text-background-padding':'2px','min-zoomed-font-size':5}},
  ];
}
export type Selection = {type:'node'|'edge'; id:string} | null;
interface Props {
  nodes:Resource[]; edges:Link[]; dark:boolean; layoutKey:string; focus:string|null;
  selection:Selection; onSelect:(s:Selection)=>void; emptyTitle:string; emptyDetail:string;
}
const nodeId = (id:string) => `n:${id}`;
const edgeId = (id:string) => `e:${id}`;
const presets = [MIN_ZOOM, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 4, MAX_ZOOM];
const noSubscription = () => () => {};
const defaultLevel = () => 1;
const shortcuts = 'Map shortcuts: + or − to zoom, 1 for 100%, F or 0 to fit the graph, S to fit the selection, and arrow keys to pan.';

function MapTools({camera, hasNodes, selectedId, expanded, toggle}: {
  camera: ZoomCamera|null; hasNodes: boolean; selectedId: string|null; expanded: boolean; toggle: () => void;
}) {
  const level = useSyncExternalStore(camera?.subscribe ?? noSubscription, camera?.level ?? defaultLevel);
  const percent = `${Math.round(level * 100)}%`;
  return <div className="map-tools" role="group" aria-label="Map controls">
    <button title="Zoom out (−)" aria-label="Zoom out" disabled={!hasNodes || level <= MIN_ZOOM} onClick={()=>camera?.step(1/ZOOM_STEP)}><Minus/></button>
    <select aria-label="Zoom level" title="Zoom level · choose a preset" value={presets.includes(level) ? level : ''} disabled={!hasNodes}
      onChange={e=>camera?.set(Number(e.currentTarget.value))}>
      <option value="" hidden>{percent}</option>
      {presets.map(z=><option key={z} value={z}>{Math.round(z*100)}%</option>)}
    </select>
    <button title="Zoom in (+)" aria-label="Zoom in" disabled={!hasNodes || level >= MAX_ZOOM} onClick={()=>camera?.step(ZOOM_STEP)}><Plus/></button>
    <i/><button title="Fit graph (F or 0)" aria-label="Fit graph" disabled={!hasNodes} onClick={()=>camera?.fit()}><Focus/></button>
    <button title="Fit selection and its connections (S)" aria-label="Fit selection" disabled={!selectedId} onClick={()=>selectedId && camera?.fitSelection(selectedId)}><Crosshair/></button>
    <button title={expanded?'Close expanded map':'Expand map'} aria-label={expanded?'Close expanded map':'Expand map'} aria-pressed={expanded} onClick={toggle}>{expanded?<Shrink/>:<Maximize/>}</button>
  </div>;
}
export function Topology({nodes,edges,dark,layoutKey,focus,selection,onSelect,emptyTitle,emptyDetail}:Props) {
  const mount = useRef<HTMLDivElement>(null);
  const core = useRef<Core|null>(null);
  const [camera, setCamera] = useState<ZoomCamera|null>(null);
  const helpId = useId();
  const selectRef = useRef(onSelect);
  const state = useRef({key:'',hasCamera:false,fingerprints:new Map<string,string>()});
  const clearPulse = useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => { selectRef.current = onSelect; },[onSelect]);
  useLayoutEffect(() => {
    if (!mount.current) return;
    const cy = cytoscape({container:mount.current, elements:[],layout:{name:'preset'},minZoom:MIN_ZOOM,maxZoom:MAX_ZOOM,
      boxSelectionEnabled:false,autounselectify:true, pixelRatio:'auto',style:[]});
    core.current = cy;
    state.current = {key:'',hasCamera:false,fingerprints:new Map()};
    cy.on('tap','node,edge', e => selectRef.current({type:e.target.isNode()?'node':'edge',id:e.target.data('rid')}));
    cy.on('tap', e => { if (e.target === cy) selectRef.current(null); });
    const controls = bindZoom(cy, mount.current);
    setCamera(controls);
    return () => { controls.destroy(); clearTimeout(clearPulse.current); core.current=null; cy.destroy(); };
  },[]);
  useLayoutEffect(() => { core.current?.style(styles(dark)); },[dark]);
  useLayoutEffect(() => {
    const cy = core.current; if (!cy) return;
    const old = state.current;
    const newView = old.key !== layoutKey || !old.hasCamera;
    const relayout = newView || cy.nodes().empty();
    const ids = new Set([...nodes.map(n=>nodeId(n.id)), ...edges.map(e=>edgeId(e.id))]);
    const fingerprints = new Map<string,string>();
    const positions = new Map<string,Position>();
    cy.nodes().forEach(n => { positions.set(n.id(),{...n.position()}); });
    const pulse = !matchMedia('(prefers-reduced-motion: reduce)').matches;
    cy.batch(() => {
      cy.elements().filter(el => !ids.has(el.id())).remove();
      nodes.forEach((n,i) => {
        const key = nodeId(n.id), f = family(n.kind), meta = families[f];
        const fingerprint = text(object(n.manifest.metadata).resourceVersion) || JSON.stringify([n.status,n.labels,n.manifest]);
        fingerprints.set(key,fingerprint);
        const name = n.name.length > 27 ? n.name.slice(0,24)+'…' : n.name;
        const data = {id:key,rid:n.id,label:`${name}\n${n.kind}`,
          color:dark?meta.color:meta.dark,icon:icons[f][+dark]};
        let el = cy.getElementById(key);
        if (el.empty()) {
          const neighbor = edges.find(e => e.source === n.id && positions.has(nodeId(e.target)) || e.target === n.id && positions.has(nodeId(e.source)));
          const anchor = neighbor && positions.get(nodeId(neighbor.source === n.id ? neighbor.target : neighbor.source));
          const angle = i * 2.399963;
          const position = anchor && !relayout ? {x:anchor.x+100*Math.cos(angle),y:anchor.y+86*Math.sin(angle)}
            : {x:(i%Math.max(1,Math.ceil(Math.sqrt(nodes.length))))*150,y:Math.floor(i/Math.max(1,Math.ceil(Math.sqrt(nodes.length))))*110};
          el = cy.add({group:'nodes',data,position});
        } else el.data(data);
        el.toggleClass('alert',attention(n.status));
        if (!relayout && pulse && old.fingerprints.get(key)!==fingerprint) el.addClass('changed');
      });
      edges.forEach(e => {
        const key = edgeId(e.id);
        const data = {id:key,rid:e.id,source:nodeId(e.source),target:nodeId(e.target),relation:e.relation};
        let el = cy.getElementById(key);
        if (el.length && (el.data('source') !== data.source || el.data('target') !== data.target)) { el.remove(); el = cy.collection(); }
        if (el.empty()) el = cy.add({group:'edges',data}); else el.data(data);
        el.toggleClass('focuswire',!!focus);
        const fingerprint = JSON.stringify([e.source,e.target,e.relation,e.evidence]);
        fingerprints.set(key,fingerprint);
        if (!relayout && pulse && old.fingerprints.get(key)!==fingerprint) el.addClass('changed');
      });
    });
    if (relayout && nodes.length) {
      // Layout is bounded; existing nodes keep their positions on live refresh.
      cy.layout({name:'cose',animate:false,fit:false,randomize:false,componentSpacing:88,nodeRepulsion:()=>12500,
        idealEdgeLength:()=>98,gravity:0.68,nodeDimensionsIncludeLabels:true,numIter:500}).run();
      if (newView) fitElements(cy);
    }
    state.current={key:layoutKey,hasCamera:!newView || nodes.length>0,fingerprints};
    clearTimeout(clearPulse.current);
    if (cy.$('.changed').length) clearPulse.current = setTimeout(()=> { if (!cy.destroyed()) cy.$('.changed').removeClass('changed'); },1400);
  },[nodes,edges,dark,layoutKey,focus]);
  useLayoutEffect(() => {
    const cy=core.current; if (!cy) return;
    cy.batch(() => {
      cy.$('.picked, .incident').removeClass('picked incident');
      if (!selection) return;
      const el = cy.getElementById(selection.type === 'node' ? nodeId(selection.id) : edgeId(selection.id));
      el.addClass('picked');
      if (el.isNode()) el.connectedEdges().addClass('incident');
      if (el.isEdge()) el.connectedNodes().addClass('picked');
    });
  },[selection,nodes,edges]);
  // One neon sweep follows a deliberate selection; it is not a traffic meter.
  useEffect(() => {
    const cy=core.current;
    if(!cy || !selection || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const wires=cy.$('edge.incident, edge.picked');
    if(!wires.length) return;
    let frame=0;
    const start=performance.now();
    const finish=()=>{ if(!cy.destroyed()) wires.removeStyle('line-style line-dash-offset'); };
    const sweep=(now:number)=>{
      if(cy.destroyed()) return;
      if(now-start>=950) {finish();return;}
      wires.style({'line-style':'dashed','line-dash-offset':-(now-start)*0.065});
      frame=requestAnimationFrame(sweep);
    };
    frame=requestAnimationFrame(sweep);
    return ()=>{cancelAnimationFrame(frame);finish();};
  },[selection,layoutKey]);
  useEffect(() => {
    if (!expanded) return;
    const close = (e:KeyboardEvent)=>{ if(e.key==='Escape')setExpanded(false); };
    window.addEventListener('keydown',close);
    return ()=>window.removeEventListener('keydown',close);
  },[expanded]);
  const selectedId = selection?.type === 'node' && nodes.some(n=>n.id===selection.id) ? nodeId(selection.id)
    : selection?.type === 'edge' && edges.some(e=>e.id===selection.id) ? edgeId(selection.id) : null;
  const keyDown = (e:MapKeyEvent<HTMLDivElement>) => {
    if (!camera || !nodes.length || e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
    switch(e.key.toLowerCase()) {
      case '+': case '=': camera.step(ZOOM_STEP); break;
      case '-': case '_': camera.step(1/ZOOM_STEP); break;
      case '1': camera.set(1); break;
      case '0': case 'f': camera.fit(); break;
      case 's': if (selectedId) camera.fitSelection(selectedId); break;
      case 'arrowup': core.current?.panBy({x:0,y:64}); break;
      case 'arrowdown': core.current?.panBy({x:0,y:-64}); break;
      case 'arrowleft': core.current?.panBy({x:64,y:0}); break;
      case 'arrowright': core.current?.panBy({x:-64,y:0}); break;
      default: return;
    }
    e.preventDefault();
  };
  return <div className={`topology-stage ${expanded?'expanded':''}`}>
    <div ref={mount} className="cy-mount" role="group" tabIndex={nodes.length ? 0 : -1} aria-disabled={!nodes.length} aria-describedby={helpId} title={shortcuts}
      aria-label="Interactive resource graph. Use Inventory for a keyboard-accessible resource list." onKeyDown={keyDown}
      onMouseDown={e=>e.currentTarget.focus({preventScroll:true})}/>
    <span id={helpId} className="sr-only">{shortcuts}</span>
    <span className="plot-mark mark-top"/><span className="plot-mark mark-bottom"/>
    {!nodes.length && <div className="empty-graph"><ScanLine size={30}/><strong>{emptyTitle}</strong><span>{emptyDetail}</span></div>}
    <MapTools camera={camera} hasNodes={!!nodes.length} selectedId={selectedId} expanded={expanded} toggle={()=>setExpanded(v=>!v)}/>
  </div>;
}
