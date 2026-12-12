import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {configPaths,explicitOverlay} from './start-with-kubeconfig.mjs';

test('parses native path lists, including quoted Windows semicolons and duplicate entries',()=>{
  assert.deepEqual(configPaths('"a;b";c;;c','win32'), ['a;b','c'].map(p=>path.resolve(p)));
  assert.deepEqual(configPaths('a:b::a','linux'), ['a','b'].map(p=>path.resolve(p)));
});
test('preserves host order, reuses trusted mount, binds only exact external files and referenced siblings',()=>{
  const tmp=mkdtempSync(path.join(os.tmpdir(),'atlas-config-paths-'));
  try{
    const kube=path.join(tmp,'kube'), ext=path.join(tmp,'remote $abc.yaml'), cert=path.join(tmp,'cert.pem');
    mkdirSync(kube); writeFileSync(ext,'fake'); writeFileSync(cert,'fixture');
    const files=[ext,path.join(kube,'remote.yaml'),path.join(tmp,'absent')];
    const app=explicitOverlay(files,kube,()=>['cert.pem','missing.pem']).services.atlas;
    assert.equal(app.environment.KUBECONFIG,'/atlas-kube-inputs/0/source/config:/kube/remote.yaml');
    assert.deepEqual(app.volumes.map(v=>v.source),[ext.replace('$','$$$$'),cert]);
    assert.ok(app.volumes.every(v=>v.read_only && !v.bind.create_host_path));
    assert.throws(()=>explicitOverlay([files[2]],''),/No files/);
  }finally{rmSync(tmp,{recursive:true,force:true});}
});

test('standard compose startup mounts the default kubeconfig directory for context discovery',()=>{
  const compose=readFileSync(new URL('../compose.yaml',import.meta.url),'utf8');
  assert.match(compose,/target:\s*\/kube/);
  assert.match(compose,/KUBECONFIG:\s*"\/kube\/\$\{ATLAS_KUBE_FILE:-config\}"/);
  assert.match(compose,/ATLAS_KUBECONFIG_DIR:\s*\/kube/);
});
