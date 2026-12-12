// Isolated Docker + browser check. Only synthetic, credential-free configs
// are mounted. No cluster is contacted for listing context names.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {explicitOverlay} from '../scripts/start-with-kubeconfig.mjs';
const project=`atlas-discovery-test-${process.pid}`, root=fileURLToPath(new URL('../',import.meta.url));
const temp=mkdtempSync(path.join(os.tmpdir(),'atlas-discovery-')), kube=path.join(temp,'kube'), ext=path.join(temp,'external.yaml');
const fixture=name=>JSON.stringify({apiVersion:'v1',kind:'Config',contexts:[{name,context:{cluster:name}}],clusters:[{name,cluster:{server:'https://127.0.0.1:1'}}]});
mkdirSync(kube); writeFileSync(path.join(kube,'config'),fixture('primary'));writeFileSync(ext,fixture('external'));
const compose=(args,overlay)=>execFileSync('docker',['compose','-p',project,'-f','compose.yaml','-f','compose.kube.yaml',...(overlay?['-f','-']:[]),...args],
  {cwd:root,env:{...process.env,ATLAS_KUBE_DIR:kube,ATLAS_KUBE_FILE:'config',ATLAS_PORT:'0'},encoding:'utf8',input:overlay});
let browser;
try{
  compose(['up','--no-build','-d','--wait','atlas'],JSON.stringify(explicitOverlay([ext],kube)));
  const port=Number(compose(['port','atlas','8080']).trim().split(':').at(-1));
  browser=await chromium.launch({...(process.env.BROWSER_PATH?{executablePath:process.env.BROWSER_PATH}:{channel:'chrome'}),headless:true});
  const page=await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`,{waitUntil:'domcontentloaded'});
  const selector=page.getByLabel('Kubernetes context');
  await selector.locator('option[value="external"]').waitFor({state:'attached'});
  assert.ok(await selector.locator('option[value="primary"]').count());
  const newPath=path.join(kube,'remote.yaml');writeFileSync(newPath,fixture('new-remote'));
  await selector.locator('option[value="new-remote"]').waitFor({state:'attached',timeout:20000});
  assert.equal(await selector.inputValue(),'__demo__'); // Never switch active clusters automatically.
  rmSync(newPath);await selector.focus();
  await selector.locator('option[value="new-remote"]').waitFor({state:'detached',timeout:20000});
  assert.ok(await selector.locator('option[value="external"]').count());
  console.log('PASS: external KUBECONFIG mount, automatic in-directory additions and removals, active selection preserved.');
}finally{
  try {await browser?.close();} finally {try {compose(['down']);}finally{rmSync(temp,{recursive:true,force:true});}}
}
