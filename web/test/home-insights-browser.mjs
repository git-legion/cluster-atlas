// Test the component in isolation, using an in-memory bundle and no cluster or HTTP server.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build, normalizePath } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = normalizePath(fileURLToPath(new URL('../home-insights-harness.tsx', import.meta.url)));
const built = await build({
  root, configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'home-insights-harness', resolveId: id => id.endsWith('home-insights-harness.tsx') ? entry : null,
    load: id => id === entry ? `
      import {createRoot} from 'react-dom/client';
      import './src/style.css';
      import {HomeInsights} from './src/HomeInsights';
      const namespace = 's'.repeat(63), resources = Array.from({length: 8}, (_, i) => ({
        namespace, name: 'payment-processor-' + 'a'.repeat(55) + i, id: 'p'+i, apiVersion: 'v1', kind: 'Pod',
        manifest: {spec:i ? {nodeName:'ip-' + 'w'.repeat(62) + i + '.example'} : {},
          status:{conditions:i ? [{type:'Ready',status:i%2?'True':'False'}] : [],containerStatuses:[{ready:true,restartCount:i}]}}
      }));
      createRoot(document.querySelector('main')).render(<HomeInsights namespace={namespace} resources={resources} partial loaded/>);
    ` : null }],
  build: { write: false, lib: { entry, name: 'HomeInsightsTest', formats: ['iife'] } },
});
const output = (Array.isArray(built) ? built : [built]).flatMap(b => b.output);
const executablePath = [process.env.BROWSER_PATH, chromium.executablePath(),
  `${process.env['ProgramFiles(x86)']}/Microsoft/Edge/Application/msedge.exe`,
  `${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`, '/usr/bin/chromium', '/usr/bin/google-chrome'].find(v => v && existsSync(v));
assert.ok(executablePath, 'Set BROWSER_PATH to a local Chromium executable.');
const browser = await chromium.launch({ executablePath, headless: true });
try {
  const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 900 } });
  const errors = [], requests = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', request => requests.push(request.url()));
  await page.setContent('<main></main>');
  for (const asset of output.filter(a => a.type === 'asset' && a.fileName.endsWith('.css'))) await page.addStyleTag({ content: String(asset.source) });
  await page.addScriptTag({ content: output.find(a => a.type === 'chunk').code });
  const readiness = page.getByRole('region', { name: 'Pod readiness' });
  const placement = page.getByRole('region', { name: 'Pod placement' });
  await readiness.waitFor();
  assert.equal((await readiness.boundingBox()).y, (await placement.boundingBox()).y);
  const ringColor = () => readiness.locator('circle.hi-ready').evaluate(e => getComputedStyle(e).stroke);
  const lightStroke = await ringColor();
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  assert.notEqual(await ringColor(), lightStroke);
  const source = readiness.locator('summary');
  await source.focus(); await page.keyboard.press('Enter');
  assert.equal(await readiness.locator('details').getAttribute('open'), '');
  assert.equal(await source.locator('svg').evaluate(e => getComputedStyle(e).transitionDuration), '0s');
  const next = placement.getByRole('button', { name: 'Next node page' });
  await next.focus(); await page.keyboard.press('Space');
  assert.ok(await placement.getByText('5–7 of 7 nodes').isVisible());
  assert.ok(await placement.getByText('Unscheduled', { exact: true }).isVisible());

  for (const width of [1280, 900, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const clipped = await page.locator('.home-insights').evaluate(el => {
      const bounds = el.getBoundingClientRect();
      return [...el.querySelectorAll('*')].filter(n => n.getBoundingClientRect().width &&
        (n.getBoundingClientRect().right > bounds.right + 1 || n.getBoundingClientRect().left < bounds.left - 1 ||
          (n instanceof HTMLElement && n.clientWidth && n.scrollWidth > n.clientWidth + 1)))
        .map(n => [n.tagName, n.getAttribute('class')]);
    });
    assert.deepEqual(clipped, [], `Clipping at ${width}px`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  assert.ok((await readiness.boundingBox()).y < (await placement.boundingBox()).y);
  assert.deepEqual(errors, []); assert.deepEqual(requests, []);
  console.log('Home insights browser checks passed: 320–1280px, long names, both themes, keyboard, reduced motion and zero requests.');
} finally {
  await browser.close();
}
