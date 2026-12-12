// node test/monitor-browser.mjs — exercise the integrated monitor at desktop
// and phone widths. Serve the production build and all API reads from memory.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const built = await build({ root, logLevel: 'error', build: { write: false } });
const assets = new Map((Array.isArray(built) ? built : [built]).flatMap(b => b.output.map(a => ['/' + a.fileName, a.type === 'chunk' ? a.code : a.source])));
const browserPath = [process.env.BROWSER_PATH, chromium.executablePath(), `${process.env['ProgramFiles(x86)']}/Microsoft/Edge/Application/msedge.exe`,
  `${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`, '/usr/bin/chromium', '/usr/bin/google-chrome'].find(v => v && existsSync(v));
assert.ok(browserPath, 'Set BROWSER_PATH to a local Chromium executable.');
const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const name = `worker-${'x'.repeat(56)}`, port = 8080, markup = `<b>${'unbroken-output'.repeat(45)}</b>`;
const nodes = [
  { kind: 'Pod', name, apiVersion: 'v1', manifest: { metadata: { uid: 'uid' }, spec: { containers: [{ name: 'application', ports: [{ containerPort: port }] }] }, status: { conditions: [{ type: 'Ready', status: 'Unknown' }] } } },
  { kind: 'Service', name: 'api', apiVersion: 'v1', manifest: { spec: { type: 'ClusterIP', clusterIP: '10.0.0.2', ports: [{ port: 80 }] } } },
  { kind: 'EndpointSlice', name: 'api-1', apiVersion: 'discovery.k8s.io/v1', labels: { 'kubernetes.io/service-name': 'api' }, manifest: { endpoints: [{ conditions: { ready: false } }] } },
].map(n => ({ id: n.name, namespace: 'test', labels: {}, status: '', ...n }));
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', colorScheme: 'dark' });
  const errors = [], reads = [], unexpected = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => { window.EventSource = undefined; });
  await page.route('**/*', route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (url.origin !== 'http://atlas.test') { unexpected.push(url.href); return route.abort(); }
    if (path === '/api/contexts') return route.fulfill({ json: { demo: '__demo__', contexts: [] } });
    if (path === '/api/snapshot') return route.fulfill({ json: { nodes, edges: [], warnings: [], updatedAt: new Date().toISOString() } });
    if (path === '/api/pod-logs' || path === '/api/workload-response') {
      reads.push(url);
      return route.fulfill({ json: path === '/api/pod-logs' ? { text: 'line 1\nline 2', truncated: true } :
        { status: 200, contentType: 'text/html', text: markup, truncated: false } });
    }
    if (path === '/atlas.svg' || path === '/favicon.ico') return route.fulfill({ status: 204 });
    const body = assets.get(path === '/' ? '/index.html' : path);
    if (!body) { unexpected.push(path); return route.abort(); }
    return route.fulfill({ body, contentType: path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html' });
  });
  await page.goto('http://atlas.test/');
  await page.getByRole('button', { name: 'Monitor', exact: true }).click();
  await page.getByRole('button', { name: new RegExp(`^${name} `) }).click();
  assert.equal(reads.length, 0);
  await page.getByRole('button', { name: 'Simulated logs', exact: true }).click();
  await page.getByLabel('Container log text').waitFor();
  assert.equal(reads[0].searchParams.get('namespace'), 'test');
  await page.getByRole('button', { name: 'Simulated response preview', exact: true }).click();
  assert.equal(reads.length, 1);
  await page.getByRole('button', { name: 'Read simulated response' }).click();
  const preview = page.getByLabel('Response body (plain text)');
  await preview.waitFor();
  assert.equal(await preview.textContent(), markup);
  assert.equal(await preview.locator('*').count(), 0);
  assert.equal(reads[1].searchParams.get('port'), String(port));
  await page.setViewportSize({ width: 320, height: 700 });
  const overflow = await page.locator('.mon-root').evaluate(el => {
    const max = el.getBoundingClientRect().right;
    return [...el.querySelectorAll('button, input, select, pre, dd, dt')].filter(e => e.getBoundingClientRect().right > max + 1).map(e => e.tagName);
  });
  assert.deepEqual(overflow, [], 'controls and long unbroken output must fit at 320px');
  const pods = page.getByRole('tab', { name: 'Pods' }); await pods.focus(); await pods.press('ArrowRight');
  await page.getByText('0/1 ready · 1 not ready', { exact: true }).waitFor();
  await page.getByRole('button', { name: /^api test/ }).click();
  assert.equal(await page.locator('.mon-root a').count(), 0, 'a private ClusterIP is not a published URL');
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  console.log('Monitor browser smoke passed: integrated tabs, opt-in reads, literal response text, endpoint counts and mobile fit.');
} finally {
  await browser.close();
}
