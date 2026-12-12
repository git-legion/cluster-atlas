// Standalone layout check with an in-memory bundle and intercepted HTTP only.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build, normalizePath } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = normalizePath(fileURLToPath(new URL('../pod-card-logs-harness.tsx', import.meta.url)));
const container = `container-${'x'.repeat(52)}`;
const built = await build({ root, configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'pod-card-logs-harness', resolveId: id => id.endsWith('pod-card-logs-harness.tsx') ? entry : null,
    load: id => id !== entry ? null : `
      import {createRoot} from 'react-dom/client';
      import {PodCardLogs} from './src/PodCardLogs';
      import './src/style.css';
      createRoot(document.querySelector('main')).render(<>{['alpha', 'beta'].map(name =>
        <PodCardLogs key={name} enabled context="fixture" namespace="shop" uid={name} interval={60_000}
        pod={{apiVersion:'v1', kind:'Pod', name, namespace:'shop', manifest:{metadata:{uid:name},
          spec:{containers:[{name:'${container}'},{name:'sidecar'}]}}}}/>)}</>);
    ` }],
  build: { write: false, lib: { entry, name: 'PodCardLogsHarness', formats: ['iife'] } },
});
const output = (Array.isArray(built) ? built : [built]).flatMap(b => b.output);
const executablePath = [process.env.BROWSER_PATH, chromium.executablePath(),
  `${process.env['ProgramFiles(x86)']}/Microsoft/Edge/Application/msedge.exe`,
  `${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`, '/usr/bin/chromium', '/usr/bin/google-chrome'].find(v => v && existsSync(v));
assert.ok(executablePath, 'Set BROWSER_PATH to a local Chromium executable.');
const browser = await chromium.launch({ executablePath });
try {
  const page = await browser.newPage({ viewport: { width: 320, height: 640 } });
  const text = `${'a'.repeat(320)}\n`.repeat(100);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><main></main>' });
    if (url.pathname === '/api/pod-logs') return route.fulfill({ json: { text } });
    return route.abort();
  });
  await page.goto('http://atlas.test/');
  for (const asset of output.filter(a => a.type === 'asset' && a.fileName.endsWith('.css'))) await page.addStyleTag({ content: String(asset.source) });
  await page.addScriptTag({ content: output.find(a => a.type === 'chunk').code });
  const alpha = page.getByLabel(`Log output for alpha / ${container}`), beta = page.getByLabel(`Log output for beta / ${container}`);
  await alpha.waitFor(); await beta.waitFor();
  const colors = new Set();
  for (const theme of ['light', 'dark']) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Overflow at 320px (${theme})`);
    colors.add(await alpha.evaluate(el => getComputedStyle(el).color));
    const betaOffset = await beta.evaluate(el => el.scrollTop);
    assert.ok(betaOffset > 0, 'Tail should initially display the newest lines');
    await alpha.focus();
    assert.ok(await alpha.evaluate(el => { el.scrollTop = 0; return el === document.activeElement && el.scrollTop === 0 && el.scrollHeight > el.clientHeight; }));
    assert.equal(await beta.evaluate(el => el.scrollTop), betaOffset, 'Scrolling one log should not scroll a neighboring log');
  }
  assert.equal(colors.size, 2, 'Text should switch with the theme');
  assert.deepEqual(errors, []);
  console.log('Per-Pod log tails: narrow layout, dark/light themes, keyboard focus and independent scrolling passed.');
} finally { await browser.close(); }
