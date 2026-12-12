// Isolated in-memory component build; HTTP and WebSocket traffic are fixtures.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build, normalizePath } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = normalizePath(fileURLToPath(new URL('../home-console-harness.tsx', import.meta.url)));
const name = `frontend-${'a'.repeat(48)}`, ns = 'operations';
const fixture = { id: 'target', apiVersion: 'v1', kind: 'Pod', name, namespace: ns, status: 'Ready', labels: {},
  manifest: { metadata: { uid: 'uid-target' }, spec: { containers: [{ name: 'application' }] }, status: { phase: 'Running' } } };
const built = await build({ root, configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'home-console-harness', resolveId: id => id.endsWith('home-console-harness.tsx') ? entry : null,
    load: id => id === entry ? `
      import {createRoot} from 'react-dom/client';
      import {HomeConsole} from './src/HomeConsole';
      import './src/style.css';
      createRoot(document.querySelector('main')).render(<HomeConsole context="dev/mock" namespace="${ns}" resources={[${JSON.stringify(fixture)}]}/>);
    ` : null }],
  build: { write: false, lib: { entry, name: 'HomeConsoleHarness', formats: ['iife'] } },
});
const output = (Array.isArray(built) ? built : [built]).flatMap(b => b.output);
const executablePath = [process.env.BROWSER_PATH, chromium.executablePath(),
  `${process.env['ProgramFiles(x86)']}/Microsoft/Edge/Application/msedge.exe`, `${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`,
  '/usr/bin/chromium', '/usr/bin/google-chrome'].find(v => v && existsSync(v));
assert.ok(executablePath, 'Set BROWSER_PATH to a local Chromium executable.');
const browser = await chromium.launch({ executablePath, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 320, height: 720 } });
  page.setDefaultTimeout(7000);
  const logs = [], sockets = [], errors = [], input = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.routeWebSocket('**/*', ws => {
    sockets.push(new URL(ws.url()));
    ws.onMessage(raw => { const m = JSON.parse(String(raw)); if (m.type === 'input') input.push(m.data); });
    ws.send(JSON.stringify({ type: 'ready' }));
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<html><meta charset="utf-8"><main></main></html>' });
    if (url.pathname === '/api/telemetry') return route.fulfill({ json: {
      uid: 'uid-target', simulated: false, observedAt: new Date().toISOString(), metricAt: new Date().toISOString(),
      cpuMilli: 20, memoryBytes: 32 * 2 ** 20, measuredPods: 1, podCount: 1,
      events: [], pods: [{ uid: 'uid-target', name, containers: ['application'] }],
    } });
    if (url.pathname === '/api/pod-logs') { logs.push(url); return route.fulfill({ json: { text: 'fixture output' } }); }
    return route.abort();
  });
  await page.goto('http://atlas.test/');
  for (const asset of output.filter(a => a.type === 'asset' && a.fileName.endsWith('.css'))) await page.addStyleTag({ content: String(asset.source) });
  await page.addScriptTag({ content: output.find(a => a.type === 'chunk').code });
  const cpu = page.getByRole('slider', { name: 'Inspect CPU usage' });
  await cpu.waitFor();
  assert.match(await cpu.getAttribute('aria-valuetext'), /20 mCPU/);
  for (const theme of ['dark', 'light']) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    for (const name of ['Monitor', 'Logs', 'Terminal']) {
      await page.getByRole('link', { name, exact: true }).click();
      assert.equal(await page.evaluate(() => document.activeElement?.id), `home-${name.toLowerCase()}`);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Home overflowed at 320px (${theme})`);
  }
  assert.deepEqual(logs, []); assert.deepEqual(sockets, []);
  await page.getByRole('button', { name: 'Read & follow logs' }).click();
  await page.getByText('fixture output').waitFor();
  assert.equal(logs[0].searchParams.get('uid'), 'uid-target');
  await page.getByRole('button', { name: 'Connect terminal' }).click();
  await page.getByText('Connected to container').waitFor();
  assert.equal(sockets[0].pathname, '/api/playground/terminal');
  const term = page.getByRole('textbox', { name: /Terminal input for/ });
  await term.focus(); await page.keyboard.type('x'); await page.keyboard.press('Shift+Escape');
  assert.equal(input.join(''), 'x');
  assert.ok(await page.getByRole('button', { name: 'Disconnect' }).evaluate(el => el === document.activeElement));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  console.log('Home console: actual charts, opt-in UID-scoped logs and xterm, keyboard links, 320px dark/light passed.');
} finally { await browser.close(); }
