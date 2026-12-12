import { Activity, Cable, Home, ListTree, Map, MessageSquare, Rocket, ScrollText, TerminalSquare } from 'lucide-react';

export const views = {
  home:{label:'Home',icon:Home,title:'Namespace home',description:'Health, resource usage and container access for one namespace.'},
  monitor:{label:'Monitor',icon:Activity,title:'Workload monitor',description:'Chart workload usage, follow logs, and inspect Service backends and network routes.'},
  logs:{label:'Live logs',icon:ScrollText,title:'Cluster live logs',description:'Tail container output and follow Kubernetes events across namespaces.'},
  map:{label:'Resource map',icon:Map,title:'Resource map',description:'Open a namespace map to trace its workloads and ownership chains.'},
  wiring:{label:'Wiring',icon:Cable,title:'Resource wiring',description:'Trace configured connections. Select a link to see its evidence.'},
  inventory:{label:'Inventory',icon:ListTree,title:'Resource inventory',description:'Browse by resource category, then filter by kind, namespace or name.'},
  playground:{label:'Playground',icon:TerminalSquare,title:'Playground',description:'Run a command, follow its API requests, or open a shell in a container.'},
  deploy:{label:'Deploy',icon:Rocket,title:'Workload deployment',description:'Create workloads from YAML and follow their Pods from scheduling to readiness.'},
  ai:{label:'Cluster Copilot',icon:MessageSquare,title:'Cluster Copilot',description:'Investigate resource health, ask about your inventory, or draft YAML for deployment.'},
} as const;
export type View = keyof typeof views;
export const navGroups = [
  {label:'Observe',views:['home','monitor','logs']},
  {label:'Explore',views:['map','wiring','inventory']},
  {label:'Operate',views:['playground','deploy','ai']},
] as const;
export function viewFromLocation(search:string):View {
  const key=new URLSearchParams(search).get('view');
  return key && Object.hasOwn(views,key) ? key as View : 'home';
}
