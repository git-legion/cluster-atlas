// Run with `node test/playground-xterm-browser.mjs`. Build in memory; every
// browser request, including WebSocket traffic, is intercepted. No server.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const built = await build({ root, logLevel: 'error', build: { write: false } });
const assets = new Map((Array.isArray(built) ? built : [built]).flatMap(b =>
  b.output.map(a => ['/' + a.fileName, a.type === 'chunk' ? a.code : a.source])));
const browserPath = [process.env.BROWSER_PATH, chromium.executablePath(), `${process.env['ProgramFiles(x86)']}/Microsoft/Edge/Application/msedge.exe`,
  `${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`, '/usr/bin/chromium', '/usr/bin/google-chrome'].find(v => v && existsSync(v));
assert.ok(browserPath, 'Set BROWSER_PATH to a local Chromium executable.');
const browser = await chromium.launch({ executablePath: browserPath, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', colorScheme: 'dark' });
  page.setDefaultTimeout(20000);
  const errors = [], frames = [], urls = [], http = [], unexpected = [];
  const lastTerminalColumns = () => frames.findLast(frame => frame.type === 'resize')?.cols ?? 0;
  await page.exposeFunction('lastTerminalColumns', lastTerminalColumns);
  const node = { id: 'pod-id', kind: 'Pod', name: `application-${'w'.repeat(46)}`, namespace: 'shop', apiVersion: 'v1', labels: {}, status: 'Ready',
    manifest: { metadata: { uid: 'uid' }, status: { phase: 'Running' }, spec: { containers: [{ name: 'application' }, { name: 'sidecar' }] } } };
  const text = '<b>' + 'long-output'.repeat(150) + '</b>';
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => { window.EventSource = undefined; });
  await page.routeWebSocket(/\/api\/playground\/terminal\b/, ws => {
    urls.push(new URL(ws.url()));
    ws.onMessage(raw => {
      const m = JSON.parse(String(raw)); frames.push(m);
      if (m.type === 'input') ws.send(JSON.stringify({ type: 'output', data: m.data }));
    });
    ws.send(JSON.stringify({ type: 'ready' }));
    ws.send(JSON.stringify({ type: 'output', data: 'fixture$ ' }));
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (url.origin !== 'http://atlas.test') { unexpected.push(url.href); return route.abort(); }
    if (path === '/api/contexts') return route.fulfill({ json: { demo: '__demo__', contexts: ['team/mock'] } });
    if (path === '/api/snapshot') return route.fulfill({ json: { nodes: [node], edges: [], warnings: [], updatedAt: new Date().toISOString() } });
    if (path === '/api/pod-logs') { http.push(path); return route.fulfill({ json: { text, truncated: false } }); }
    if (path === '/api/playground/command') {
      http.push(path); assert.equal(route.request().headers()['x-atlas-action'], 'playground');
      return route.fulfill({ json: { output: text, ok: true, simulated: false,
        steps: [{ label: 'API request', detail: 'HTTP 200', status: 'ok', durationMs: 9 }] } });
    }
    if (path === '/atlas.svg' || path === '/favicon.ico') return route.fulfill({ status: 204 });
    const body = assets.get(path === '/' ? '/index.html' : path);
    if (!body) { unexpected.push(path); return route.abort(); }
    return route.fulfill({ body, contentType: path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html' });
  });
  await page.goto('http://atlas.test/');
  await page.getByLabel('Kubernetes context').selectOption('team/mock');
  await page.getByRole('button', { name: 'Playground', exact: true }).click();
  await page.getByRole('button', { name: 'Connect terminal' }).waitFor();
  assert.equal(urls.length, 0); assert.deepEqual(http, []);
  await page.getByRole('button', { name: 'Connect terminal' }).click();
  await page.getByText('Connected to container', { exact: true }).waitFor();
  assert.equal(urls[0].searchParams.get('context'), 'team/mock');
  const input = page.getByRole('textbox', { name: /Terminal input for/ });
  await input.focus(); await page.keyboard.type('hello'); await page.keyboard.press('Enter');
  await page.keyboard.press('Shift+Escape');
  assert.equal(await page.getByRole('button', { name: 'Disconnect' }).evaluate(el => el === document.activeElement), true);
  assert.match(frames.filter(m => m.type === 'input').map(m => m.data).join(''), /hello\r/);
  await page.getByRole('button', { name: 'Read log tail' }).click();
  await page.getByRole('button', { name: 'Run kubectl get pods', exact: true }).click();
  await page.getByText('Measured: 9 ms').waitFor();
  assert.equal(await page.getByLabel('Container log text').textContent(), text);
  assert.equal(await page.getByLabel('Kubernetes command output').textContent(), text);
  const desktopCols = lastTerminalColumns();
  assert.ok(desktopCols > 0, 'Expected desktop dimensions from the connected terminal');
  await page.setViewportSize({ width: 320, height: 700 });
  await page.getByLabel('Appearance').selectOption('light');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Mobile page overflowed');
  // Layout, the fit callback and WebSocket delivery run independently of the theme change.
  await page.waitForFunction(async desktop => {
    const cols = await window.lastTerminalColumns();
    return cols > 0 && cols < desktop;
  }, desktopCols);
  await page.getByLabel('Playground container').selectOption('sidecar');
  await page.getByRole('button', { name: 'Connect terminal' }).waitFor();
  assert.equal(await page.getByLabel('Container log text').count(), 0);
  assert.equal(urls.length, 1, 'Target changes must not open another socket');
  assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
  console.log('Playground browser checks passed: real xterm input/resize, keyboard escape, API reads, theme, reduced motion and 320px layout.');
} finally { await browser.close(); }
