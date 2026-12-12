// Start Atlas with the same KUBECONFIG path list as this shell. Compose
// cannot translate Windows drive letters or add bind mounts from an env list.
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const literal = s => s.replaceAll('$', '$$$$'); // Compose interpolation, not shell escaping.
export function configPaths(value, platform=process.platform) {
  const entries = platform === 'win32' ? (value.match(/(?:[^;"]|"[^"]*")+/g) || []).map(s=>s.replaceAll('"','')) : value.split(':');
  return [...new Set(entries.filter(Boolean).map(s=>path.resolve(s)))];
}
const inside = (dir, filename) => {
  const rel=path.relative(dir, filename);
  return rel && rel!=='..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : '';
};
const regular = f => {try{return statSync(f).isFile();}catch{return false;}};
const directory = f => {try{return statSync(f).isDirectory();}catch{return false;}};

function certRefs(filename) {
  // Request *only* file references. Never output auth objects, tokens, file contents or a flattened config.
  const query='{range .clusters[*]}{.cluster.certificate-authority}{"\\n"}{end}'+
    '{range .users[*]}{.user.client-certificate}{"\\n"}{.user.client-key}{"\\n"}{.user.tokenFile}{"\\n"}{end}';
  const r=spawnSync('kubectl',['--kubeconfig',filename,'config','view','-o',`jsonpath=${query}`],{encoding:'utf8',timeout:15000});
  if(r.error?.code==='ENOENT') return []; // Embedded credentials need no helper.
  if(r.status!==0) throw Error('Could not inspect credential file references in an explicit kubeconfig. Check it with kubectl config view.');
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

export function explicitOverlay(paths, mountedDir, references=certRefs) {
  const volumes=[], sources=[];
  const bind=(src,target)=>{
    if(!volumes.some(v=>v.target===literal(target)))volumes.push({type:'bind',source:literal(src),target:literal(target),read_only:true,bind:{create_host_path:false}});
  };
  for (const [i,file] of paths.entries()) {
    const under=mountedDir && inside(mountedDir,file);
    if(under&&!under.includes(':')) {sources.push(`/kube/${under}`);continue;}
    if(!regular(file)) continue; // client-go likewise skips absent entries in a list.
    const base=`/atlas-kube-inputs/${i}`, target=`${base}/source/config`;
    bind(file,target); sources.push(target);
    for (const ref of references(file)) {
      const owner=path.dirname(file), actual=path.resolve(owner,ref);
      const rel=inside(owner,actual);
      // Only bind referenced files, never a user's entire home or download directory.
      if(!rel||!regular(actual)) continue;
      const dest=`${base}/source/${rel}`;
      if(dest===target && actual!==file)throw Error('An external kubeconfig has a conflicting credential filename; use embedded certificate data.');
      bind(actual,dest);
    }
  }
  if(!sources.length)throw Error('No files from KUBECONFIG are available to mount.');
  return {services:{atlas:{environment:{KUBECONFIG:literal(sources.join(':'))},volumes}}};
}

function main() {
  const base=['compose','-f','compose.yaml'], kube=['-f','compose.kube.yaml'];
  const up=['up','--build','-d','--wait','atlas'];
  if(!process.env.KUBECONFIG) return spawnSync('docker',[...base,...kube,...up],{cwd:root,stdio:'inherit'}).status??1;
  const paths=configPaths(process.env.KUBECONFIG);
  // Resolve the same .env/ATLAS_KUBE_DIR/UID settings Compose would use.
  const res=spawnSync('docker',[...base,...kube,'config','--format','json'],{cwd:root,encoding:'utf8'});
  if(res.status!==0)throw Error('Could not resolve the Atlas Compose configuration.');
  const atlas=JSON.parse(res.stdout).services.atlas;
  const standard=atlas.volumes.find(v=>v.target==='/kube')?.source;
  const mounted=standard && directory(standard) ? standard : '';
  const overlay=explicitOverlay(paths,mounted);
  if(!mounted) {
    overlay.services.atlas.user=atlas.user;
    overlay.services.atlas.environment.ATLAS_HOST_LOOPBACK=atlas.environment.ATLAS_HOST_LOOPBACK;
  }
  // The generated overlay contains paths only and is never written to disk.
  return spawnSync('docker',[...base,...(mounted?kube:[]),'-f','-',...up.slice(0,-1),'--force-recreate','atlas'],{
    cwd:root,input:JSON.stringify(overlay),stdio:['pipe','inherit','inherit'],
  }).status??1;
}
if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.exitCode=main(); } catch(e) {console.error(e.message);process.exitCode=1;}
}
