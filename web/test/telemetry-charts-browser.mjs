// Isolated chart smoke test: bundle the component in memory, without starting an app or server.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build, normalizePath } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = normalizePath(fileURLToPath(new URL('../chart-harness.tsx', import.meta.url)));
const built = await build({
  root, configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'chart-harness', resolveId: id => id.endsWith('chart-harness.tsx') ? entry : null, load: id => id === entry ? `
    import {createRoot} from 'react-dom/client';
    import {TelemetryCharts} from './src/TelemetryCharts';
    import './src/style.css';
    const time = Date.UTC(2026, 11, 10, 4);
    const samples = [0, 1000, 9000].map((dt, i) => ({time: time + dt, cpuMilli: i * 70, memoryBytes: i * 2 ** 29}));
    const activity = samples.map(({time}, i) => ({time, normal:i, warning:i === 1 ? null : 0, logs:i * 2}));
    createRoot(document.querySelector('main')).render(<TelemetryCharts samples={samples} activity={activity} simulated/>);
  ` : null }],
  build: { write: false, lib: { entry, name: 'ChartHarness', formats: ['iife'] } },
});
const output = (Array.isArray(built) ? built : [built]).flatMap(b => b.output);
const path = [process.env.BROWSER_PATH, chromium.executablePath(), `${process.env['ProgramFiles(x86)']}/Microsoft/Edge/Application/msedge.exe`,
  `${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`, '/usr/bin/chromium', '/usr/bin/google-chrome'].find(v => v && existsSync(v));
assert.ok(path, 'Set BROWSER_PATH to a local Chromium executable.');
const browser = await chromium.launch({ executablePath: path, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 900 }, hasTouch: true, reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setContent('<main style="width:100%;margin:0;padding:0;"></main>');
  for (const asset of output.filter(a => a.type === 'asset' && a.fileName.endsWith('.css'))) await page.addStyleTag({ content: String(asset.source) });
  await page.addScriptTag({ content: output.find(a => a.type === 'chunk').code });
  const cpu = page.getByRole('region', { name: 'CPU usage', exact: true }), memory = page.getByRole('region', { name: 'Memory usage', exact: true });
  const picker = cpu.getByRole('slider', { name: 'Inspect CPU usage' }), wave = cpu.locator('.tc-wave');
  const checkFit = async () => {
    const overflow = await page.locator('.tc-dashboard').evaluate(el => {
      if (el.scrollWidth <= el.clientWidth) return null;
      const bounds = el.getBoundingClientRect();
      return { width: el.clientWidth, scroll: el.scrollWidth, overflowing: [...el.querySelectorAll('*')]
        .filter(node => node.getBoundingClientRect().right > bounds.right + 1)
        .map(node => `${node.tagName}.${node.getAttribute('class') ?? ''}`) };
    });
    assert.equal(overflow, null, JSON.stringify(overflow));
  };
  await picker.waitFor({ timeout: 5000 });
  const color = r => r.locator('.tc-wave').first().evaluate(svg => getComputedStyle(svg).color);
  const light = await color(cpu);
  assert.notEqual(light, await color(memory));
  assert.equal((await cpu.boundingBox()).y, (await memory.boundingBox()).y);
  const wide = await wave.boundingBox();
  await page.mouse.move(wide.x + wide.width * .23, wide.y + wide.height / 2);
  assert.match(await picker.getAttribute('aria-valuetext'), /CPU: 70 mCPU/);
  await picker.focus(); await page.keyboard.press('End');
  assert.match(await picker.getByRole('tooltip').innerText(), /140 mCPU/);
  await page.keyboard.press('Escape');
  assert.equal(await picker.getByRole('tooltip').count(), 0);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; document.querySelector('main').style.width = '132px'; });
  assert.notEqual(await color(cpu), light);
  assert.ok((await memory.boundingBox()).y > (await cpu.boundingBox()).y);
  await checkFit();
  await page.evaluate(() => { document.querySelector('main').style.width = '200px'; });
  assert.equal(await cpu.locator('.tc-tip-dot').evaluate(el => getComputedStyle(el).animationName), 'none');
  const small = await wave.boundingBox();
  await page.touchscreen.tap(small.x + small.width * .03, small.y + small.height / 2);
  assert.match(await picker.getByRole('tooltip').innerText(), /CPU\s+0 mCPU/);
  await checkFit();
  const activity = page.getByRole('slider', { name: 'Inspect Activity per poll' });
  await activity.focus(); await page.keyboard.press('Home'); await page.keyboard.press('ArrowRight');
  assert.match(await activity.getAttribute('aria-valuetext'), /Normal events: 1; Warning events: Unavailable; Log lines: 2/);
  assert.deepEqual(errors, []);
  console.log('Telemetry chart browser checks passed: hover, tap, keyboard, themes, reduced motion and a 200px panel.');
} finally {
  await browser.close();
}
