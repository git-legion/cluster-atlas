// Standalone browser acceptance: build in memory, intercept every request.
// No server, kubeconfig or cluster is needed. Run from web with
// node test/command-flow-browser.mjs (BROWSER_PATH is optional).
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark', reducedMotion: 'no-preference' });
  page.setDefaultTimeout(15000);
  const commands = [], unexpected = [], errors = [];
  const pod = { id: 'pod-id', kind: 'Pod', name: 'sample', namespace: 'shop', apiVersion: 'v1', labels: {}, status: 'Ready',
    manifest: { metadata: { uid: 'uid' }, status: { phase: 'Running' }, spec: { containers: [{ name: 'web' }] } } };
  await page.addInitScript(() => { window.EventSource = undefined; });
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (url.origin !== 'http://atlas.test') { unexpected.push(url.href); return route.abort(); }
    if (path === '/api/contexts') return route.fulfill({ json: { demo: '__demo__', contexts: [] } });
    if (path === '/api/snapshot') return route.fulfill({ json: { nodes: [pod], edges: [], warnings: [], updatedAt: new Date().toISOString() } });
    if (path === '/api/playground/command') {
      const { command } = route.request().postDataJSON(); commands.push(command);
      const ok = command !== 'kubectl logs missing';
      return route.fulfill({ json: { output: ok ? 'fixture output' : 'fixture failed', ok, simulated: true,
        steps: [{ label: 'Offline fixture', detail: 'No process started', status: 'info' }, { label: 'Fixture result', detail: ok ? 'Read sample' : 'Not found', status: ok ? 'ok' : 'error' }] } });
    }
    if (path === '/atlas.svg' || path === '/favicon.ico') return route.fulfill({ status: 204 });
    const body = assets.get(path === '/' ? '/index.html' : path);
    if (!body) { unexpected.push(path); return route.abort(); }
    return route.fulfill({ body, contentType: path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html' });
  });
  await page.goto('http://atlas.test/');
  const btn = name => page.getByRole('button', { name, exact: typeof name === 'string' });
  const map = page.getByRole('group', { name: 'Protocol map' });
  const slider = page.getByRole('slider', { name: 'Walkthrough step' });
  const submit = async command => { await page.getByLabel('Kubernetes command', { exact: true }).fill(command); await btn('Run').click(); };
  await btn('Playground').click();
  await btn('Run kubectl get pods').click();
  await page.getByText('Simulated trace', { exact: true }).waitFor();
  // Keep the existing deployed smoke interaction meaningful.
  await page.getByText('How Kubernetes handles a resource read', { exact: true }).click();
  await page.getByText('API server access checks', { exact: true }).waitFor();
  assert.equal(await page.getByRole('list', { name: 'Execution stages' }).getByRole('listitem').count(), 2);
  await page.waitForFunction(() => Number(document.querySelector('.cf-scrub input').value) >= 2);
  const packet = map.locator('.cf-packet');
  assert.equal(await packet.evaluate(p => getComputedStyle(p).animationPlayState), 'running');
  const offset = await packet.evaluate(p => getComputedStyle(p).strokeDashoffset);
  await page.waitForFunction(previous => getComputedStyle(document.querySelector('.cf-packet')).strokeDashoffset !== previous, offset);
  await btn('Pause walkthrough').click();
  assert.equal(await map.locator('.cf-packet').evaluate(p => getComputedStyle(p).animationPlayState), 'paused');
  await btn('Replay walkthrough').click(); assert.equal(await slider.inputValue(), '1');
  await btn('Next step').click(); assert.equal(await slider.inputValue(), '2');
  await submit('kubectl logs sample');
  await page.getByText('How Kubernetes handles a log request', { exact: true }).waitFor();
  await btn(/Inspect Kubelet:/).click();
  await page.getByText('Forward the log request to the node', { exact: true }).waitFor();
  assert.equal(await map.locator('[data-node="kubelet"]').getAttribute('data-phase'), 'target');
  await submit('kubectl logs missing');
  await page.getByText('Failed · no internal path inferred', { exact: true }).waitFor();
  assert.equal(await map.locator('.cf-wire').count(), 0);
  await btn('Pod logs').click(); await btn('Run outcome').click();
  assert.equal(await map.locator('.cf-wire').count(), 0);
  await page.getByLabel('Command history').selectOption('1');
  await page.getByText('How Kubernetes handles a resource read', { exact: true }).waitFor();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await btn(/Deployment rollout/).click();
  assert.equal(await map.getAttribute('data-playing'), 'false');
  assert.equal(await map.locator('.cf-packet').evaluate(p => getComputedStyle(p).animationName), 'none');
  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForFunction(() => {
      const m = document.querySelector('.cf-map'); return (m.dataset.stacked === 'true') === (m.clientWidth < 525);
    });
    const clipped = await map.locator('.cf-node').evaluateAll(nodes => nodes.filter(n =>
      n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1).map(n => n.textContent));
    assert.deepEqual(clipped, [], `Node text overflows at ${width}px`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `Page overflows at ${width}px`);
  }
  await map.focus(); await page.keyboard.press('End');
  await page.getByText('Publish Pod status', { exact: true }).waitFor();
  await page.keyboard.press('Home'); await page.keyboard.press('ArrowRight');
  assert.equal(await slider.inputValue(), '2');
  await page.keyboard.press('Space'); await btn('Pause walkthrough').waitFor();
  await page.keyboard.press('Space'); await btn('Play walkthrough').waitFor();
  await btn('Optional Service routing').click(); await btn(/Inspect kube-proxy:/).click();
  await page.getByText('Watch Services and EndpointSlices', { exact: true }).waitFor();
  assert.deepEqual(commands, ['kubectl get pods', 'kubectl logs sample', 'kubectl logs missing']);
  assert.deepEqual(unexpected, []); assert.deepEqual(errors, []);
  console.log('PASS: auto get/log paths, moving/paused packet, history, failure, no-write rollout, Service side path, reduced motion, keyboard and 320px layout.');
} finally { await browser.close(); }
