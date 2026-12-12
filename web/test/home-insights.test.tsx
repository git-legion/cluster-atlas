// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HomeInsights, type HomeInsightsProps } from '../src/HomeInsights';
import type { Resource } from '../src/model';

const pod = (n: number, namespace = 'shop'): Resource => ({
  id: `${namespace}/p${n}`, name: `${namespace}-p${n}`, apiVersion: 'v1', kind: 'Pod', namespace, status: 'Running', labels: {},
  manifest: {
    spec: n ? { nodeName: `node-${n}` } : {},
    status: { phase: 'Running', conditions: n ? [{ type: 'Ready', status: n % 2 ? 'True' : 'False' }] : [],
      containerStatuses: [{ ready: true, restartCount: n }] },
  },
});
const base: HomeInsightsProps = { namespace: 'shop', loaded: true, partial: false, resources: [] };
const region = (name: string) => within(screen.getByRole('region', { name }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('distinguishes no selection, initial load, unavailable, partial visibility, and observed empty states', () => {
  const { rerender } = render(<HomeInsights {...base} namespace=""/>);
  expect(screen.getByRole('status').textContent).toContain('Choose a namespace');
  rerender(<HomeInsights {...base} loaded={false} resources={[pod(0)]}/>);
  expect(screen.getByRole('status').textContent).toContain('Reading namespace snapshot');
  expect(screen.queryByRole('region', { name: 'Pod readiness' })).toBeNull();
  rerender(<HomeInsights {...base} loaded={false} partial/>);
  expect(screen.getByRole('status').textContent).toContain('Snapshot unavailable');
  rerender(<HomeInsights {...base} partial resources={[pod(4, 'elsewhere')]}/>);
  expect(screen.getByRole('status').textContent).toContain('Pod access may be restricted');
  rerender(<HomeInsights {...base} resources={[{ ...pod(4), kind: 'Service' }]}/>);
  expect(screen.getByRole('status').textContent).toContain('No Pods observed');
});

it('exposes numeric chart equivalents for only the selected namespace without any request', () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  render(<HomeInsights {...base} partial resources={[pod(0), pod(1), pod(2), pod(50, 'other'), pod(80, '')]}/>);
  expect(screen.getByRole('status').textContent).toContain('Counts reflect visible Pods only');
  const labels = (name: string) => within(screen.getByRole('list', { name })).getAllByRole('listitem').map(i => i.textContent);
  expect(labels('Pod readiness counts')).toEqual(['Ready 1', 'Not ready 1', 'Unknown 1']);
  expect(region('Pod readiness').getByText('Container readiness')).toBeTruthy();
  expect(region('Pod readiness').getByText('1 of 1 reporting app containers ready in 1 Pod without a Ready condition.')).toBeTruthy();
  const source = screen.getByText('How readiness is counted');
  fireEvent.click(source);
  expect(source.closest('details')?.open).toBe(true);
  expect(source.closest('details')?.textContent).toContain('Phase is not used.');
  expect(labels('Pod counts by node')).toEqual(['node-1 1', 'node-2 1', 'Unscheduled 1']);
  expect(labels('Reported restarts by Pod')).toEqual(['shop-p2 2', 'shop-p1 1', 'shop-p0 0']);
  expect(region('Restarts by Pod').getByText('3 of 3 Pods reporting counters.')).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});

it('distinguishes unreported counters from observed zero and keeps missing assignments visible', () => {
  const missing = { ...pod(0), manifest: {} };
  const { rerender } = render(<HomeInsights {...base} resources={[missing]}/>);
  expect(region('Restarts by Pod').getByText('—')).toBeTruthy();
  expect(region('Restarts by Pod').getByText('No restart counters reported.')).toBeTruthy();
  expect(region('Pod placement').getByText('Unscheduled')).toBeTruthy();
  rerender(<HomeInsights {...base} resources={[pod(0)]}/>);
  expect(region('Restarts by Pod').queryByText('—')).toBeNull();
  expect(region('Restarts by Pod').getByText('1 of 1 Pod reporting counters.')).toBeTruthy();
  expect(screen.getByRole('list', { name: 'Reported restarts by Pod' }).textContent).toBe('shop-p0 0');
});

it('pages long lists, keeps unscheduled visible, and handles changing namespaces and shrinking snapshots', () => {
  const resources = Array.from({ length: 10 }, (_, n) => pod(n));
  const { rerender } = render(<HomeInsights {...base} resources={resources}/>);
  const placement = region('Pod placement'), restarts = region('Restarts by Pod');
  fireEvent.click(placement.getByRole('button', { name: 'Next node page' }));
  expect(placement.getByText('5–8 of 9 nodes')).toBeTruthy();
  expect(placement.getByText('Unscheduled')).toBeTruthy();
  expect(restarts.getByText('1–4 of 10 Pods')).toBeTruthy();
  fireEvent.click(restarts.getByRole('button', { name: 'Next Pod page' }));
  fireEvent.click(restarts.getByRole('button', { name: 'Next Pod page' }));
  expect((restarts.getByRole('button', { name: 'Next Pod page' }) as HTMLButtonElement).disabled).toBe(true);
  rerender(<HomeInsights {...base} resources={resources.slice(0, 5)}/>);
  expect(restarts.getByText('5–5 of 5 Pods')).toBeTruthy();
  const other = resources.map((_, n) => pod(n, 'other'));
  rerender(<HomeInsights {...base} namespace="other" resources={[...resources, ...other]}/>);
  expect(region('Restarts by Pod').getByText('1–4 of 10 Pods')).toBeTruthy();
  expect(screen.queryByText(/^shop-p/)).toBeNull();
  expect(screen.getByText('other-p9')).toBeTruthy();
});
