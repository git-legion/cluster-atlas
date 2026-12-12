import { useEffect, useMemo, useRef, useState } from 'react';
import type { RunEntry } from './ObservedCommandPath';
import { PlaygroundTerminal } from './PlaygroundTerminal';
import { LiveWorkloadMap } from './LiveWorkloadMap';
import { CommandWorkloadObservation } from './CommandWorkloadObservation';
import { isPreview, namedPodRead, workloadSubjects } from './command-observations';
import { DEMO, type Resource } from './model';
import type { Result } from './playground-data';
import type { DeployTarget, RolloutPod, RolloutSample } from './rollout-demo';
import { RolloutGraph } from './RolloutGraph';

type Props={entry:RunEntry;context:string;namespace:string;resources:Resource[];pins:WeakMap<Result,Map<string,DeployTarget>>;shell:string};
type Frame={sample?:RolloutSample;current:boolean;note?:string};

function SessionMap({entry,context,namespace,shell,sample,current,note}:Pick<Props,'entry'|'context'|'namespace'|'shell'>&Frame){
  const [session,setSession]=useState<{uid:string;name:string;container:string;shell:string;id:number}>();
  const serial=useRef(0),slot=useRef<HTMLDivElement>(null);
  const activePod=sample?.pods.find(p=>p.uid===session?.uid);
  const available=current && !!session && !!activePod?.runningContainers?.includes(session.container) && activePod.phase==='Running';
  useEffect(()=>{
    // Never revive an old shell on a later refresh after a replacement or exit.
    if(session && !available)setSession(undefined);
  },[available,session]);
  useEffect(()=>{if(session)slot.current?.scrollIntoView?.({block:'nearest'});},[session]);
  function connect(pod:RolloutPod,container:string){
    if(!current || context===DEMO || !pod.nodeName || pod.phase!=='Running' || !pod.runningContainers?.includes(container))return;
    setSession({uid:pod.uid,name:pod.name,container,shell,id:++serial.current});
  }
  return <><LiveWorkloadMap {...{entry,context,namespace,sample,current,note}} onExec={context!==DEMO?connect:undefined}/>
    {session && available && <div className="lw-session" ref={slot}>
      <button type="button" className="pg-btn" onClick={()=>setSession(undefined)}>Close Pod terminal</button>
      <PlaygroundTerminal key={session.id} context={context} namespace={namespace} pod={session.name} container={session.container}
        uid={session.uid} shell={session.shell} unavailable="" autoConnect/>
    </div>}</>;
}

export function RunWalkthrough({entry,context,namespace,resources,pins,shell}:Props){
  const base={entry,context,namespace,shell},result=entry.result;
  const subjects=useMemo(()=>result?workloadSubjects(entry.command,result,namespace):[],[entry.command,result,namespace]);
  const map=(reading:Frame)=><SessionMap {...base} {...reading} note={reading.note??(result?.ok && namedPodRead(entry.command)?
    'Following an existing Pod. Its placement and events are observations, not effects of this read.':undefined)}/>;
  if(result && entry.state==='Completed' && context!==DEMO && subjects.length){
    return <CommandWorkloadObservation {...{context,namespace,resources,pins,result,subjects}} command={entry.command} renderObservation={map}/>;
  }
  if(context===DEMO && result?.ok && result.simulated){
    // The offline run fixture doesn't mutate inventory. Its preview can be
    // replayed locally, but it never offers exec or accesses a live endpoint.
    const name=/^\[Demo simulation\] Would create Pod ([a-z0-9.-]+) in namespace /.exec(result.output)?.[1];
    if(name)return <RolloutGraph context={context} target={{kind:'Pod',name,namespace,uid:`demo-run-${entry.id}`,
      simulated:true,startedAt:Date.parse(entry.startedAt),containers:[name]}} renderObservation={map}/>;
  }
  let note:string;
  if(entry.state==='Failed')note='Command failed. No workload is attached to this run.';
  else if(entry.state==='Canceled')note='Command canceled. Its final cluster state is unknown.';
  else if(isPreview(entry.command))note='Dry run or local preview: no deployed Pod to follow or connect to.';
  else if(entry.state==='Running')note='Waiting for the command to identify an accepted workload.';
  else note='No identifiable Pod, Deployment, or StatefulSet write was reported by this command.';
  return map({current:false,note});
}
