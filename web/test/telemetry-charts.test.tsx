// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TelemetryCharts, type TelemetryPoint } from '../src/TelemetryCharts';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const t = Date.UTC(2026, 11, 10, 4);
const sample = (seconds: number, cpuMilli: number | null, memoryBytes: number | null = null): TelemetryPoint =>
  ({ time: t + seconds * 1000, cpuMilli, memoryBytes });
const region = (name: string) => screen.getByRole('region', { name });
const slider = (title: string) => screen.getByRole('slider', { name: `Inspect ${title}` });
const ts = (node: HTMLElement) => within(node).getByRole('tooltip').querySelector('time')!.dateTime;

it('renders three named empty regions without inventing samples or claiming a live source', () => {
  const { rerender } = render(<TelemetryCharts samples={[]} activity={[]} simulated/>);
  for (const name of ['CPU usage', 'Memory usage', 'Activity per poll']) {
    expect(within(region(name)).getByText('No samples yet')).toBeTruthy();
    expect(within(region(name)).queryByRole('slider')).toBeNull();
  }
  expect(within(region('Telemetry charts')).getByText('Simulated')).toBeTruthy();
  rerender(<TelemetryCharts samples={[]} activity={[]} simulated={false}/>);
  expect(screen.queryByText('Simulated')).toBeNull();
  expect(screen.getByText('Observed')).toBeTruthy();
});

it('draws zero, breaks both line and fill at nulls, and positions observations by elapsed time', () => {
  const samples = [sample(0, 0), sample(5, 6), sample(10, null), sample(15, 5), sample(40, 4)];
  render(<TelemetryCharts samples={samples} activity={[]} simulated={false}/>);
  const cpu = region('CPU usage'), mem = region('Memory usage');
  const points = [...cpu.querySelectorAll('.tc-dot')];
  expect(points.map(dot => dot.getAttribute('cx'))).toEqual(['2%', '14%', '38%', '98%']);
  expect(points[0].getAttribute('cy')).toBe('90%');
  expect(cpu.querySelector('.tc-line')!.getAttribute('d')?.match(/M/g)).toHaveLength(2);
  expect(cpu.querySelector('path[fill]')!.getAttribute('d')?.match(/Z/g)).toHaveLength(2);
  expect(mem.querySelector('.tc-dot, .tc-line')).toBeNull();
  expect(within(mem).getByText('No readings')).toBeTruthy();
  const control = slider('CPU usage');
  fireEvent.keyDown(control, { key: 'Home' });
  expect(within(control).getByRole('tooltip').textContent).toContain('0 mCPU');
  fireEvent.keyDown(control, { key: 'ArrowRight' });
  fireEvent.keyDown(control, { key: 'ArrowRight' });
  expect(within(control).getByRole('tooltip').textContent).toContain('Unavailable');
  expect(cpu.querySelector('.tc-selected')).toBeNull();
  expect(control.getAttribute('aria-valuetext')).toContain('CPU: Unavailable');
});

it('shows a solitary real reading and uses binary memory units, including small nonzero values', () => {
  const { rerender } = render(<TelemetryCharts samples={[sample(0, 1, 2 ** 30)]} activity={[]} simulated={false}/>);
  const mem = region('Memory usage'), control = slider('Memory usage');
  expect(mem.querySelector('.tc-dot')?.getAttribute('cx')).toBe('50%');
  expect(mem.querySelector('.tc-line')).toBeNull();
  fireEvent.focus(control);
  expect(within(control).getByRole('tooltip').textContent).toContain('1 GiB');
  expect(ts(control)).toBe(new Date(t).toISOString());
  rerender(<TelemetryCharts samples={[sample(0, 1, 2 ** 30), sample(5, 0.001, 2 ** 19), sample(10, null, 1)]} activity={[]} simulated={false}/>);
  expect(ts(control)).toBe(new Date(t).toISOString()); // new data did not move the inspected sample
  fireEvent.keyDown(control, { key: 'ArrowRight' });
  expect(control.getAttribute('aria-valuetext')).toContain('0.5 MiB');
  fireEvent.keyDown(control, { key: 'End' });
  expect(control.getAttribute('aria-valuetext')).toContain('<0.01 MiB');
  const cpu = slider('CPU usage');
  fireEvent.keyDown(cpu, { key: 'ArrowLeft' });
  expect(cpu.getAttribute('aria-valuetext')).toContain('<0.01 mCPU');
  fireEvent.keyDown(control, { key: 'Escape' });
  expect(within(control).queryByRole('tooltip')).toBeNull();
});

it('keeps Normal, Warning and selected-tail lines distinct; shows counts, not rates or cumulative totals', () => {
  const activity = [{ time: t, normal: 6, warning: 2, logs: null }, { time: t + 4023, normal: null, warning: 0, logs: 4 }];
  render(<TelemetryCharts samples={[]} activity={activity} simulated/>);
  const chart = region('Activity per poll'), control = slider('Activity per poll');
  expect(within(chart).getByText(/selected container’s log tail/)).toBeTruthy();
  const lanes = [...chart.querySelectorAll('.tc-lane')];
  expect(lanes.map(lane => lane.getAttribute('data-tone'))).toEqual(['normal', 'warning', 'logs']);
  expect(lanes.map(lane => lane.querySelectorAll('.tc-dot').length)).toEqual([1, 2, 1]);
  expect(chart.querySelector('.tc-line')).toBeNull(); // counts are discrete, not a continuous signal
  fireEvent.focus(control);
  expect(control.getAttribute('aria-valuetext')).toContain('Normal events: Unavailable; Warning events: 0; Log lines: 4');
  expect(ts(control)).toBe(new Date(t + 4023).toISOString());
  fireEvent.keyDown(control, { key: 'Home' });
  expect(control.getAttribute('aria-valuetext')).toContain('Normal events: 6; Warning events: 2; Log lines: Unavailable');
  fireEvent.blur(control);
  expect(within(chart).queryByRole('tooltip')).toBeNull();
});

it('uses nearest timestamp for mouse and touch, clamps to endpoints, and dismisses a hover on leave', () => {
  class Pointer extends MouseEvent { pointerType: string; constructor(type: string, init: PointerEventInit) { super(type, init); this.pointerType = init.pointerType ?? 'mouse'; } }
  vi.stubGlobal('PointerEvent', Pointer);
  render(<TelemetryCharts samples={[sample(0, 10), sample(1, 20), sample(60, 30)]} activity={[]} simulated={false}/>);
  const chart = region('CPU usage'), control = slider('CPU usage');
  vi.spyOn(chart.querySelector('.tc-wave')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 200, 82));
  fireEvent.pointerMove(control, { clientX: 154, pointerType: 'mouse' });
  expect(ts(control)).toBe(new Date(t + 1000).toISOString());
  fireEvent.pointerLeave(control, { pointerType: 'mouse' });
  expect(within(chart).queryByRole('tooltip')).toBeNull();
  fireEvent.pointerDown(control, { clientX: 350, pointerType: 'touch' });
  expect(ts(control)).toBe(new Date(t + 60000).toISOString());
  fireEvent.pointerMove(control, { clientX: 80, pointerType: 'touch' });
  expect(ts(control)).toBe(new Date(t).toISOString());
  expect(document.activeElement).toBe(control);
});

it('bounds large histories and ignores invalid timestamps and values, without modifying caller data', () => {
  const samples = Array.from({ length: 230 }, (_, i) => sample(i, i, 0));
  const source = [...samples, sample(228, NaN, -1), { ...sample(0, 1), time: Infinity }];
  render(<TelemetryCharts samples={source} activity={[]} simulated={false}/>);
  const cpu = slider('CPU usage');
  expect(Number(cpu.getAttribute('aria-valuemax'))).toBeLessThanOrEqual(180);
  fireEvent.keyDown(cpu, { key: 'Home' });
  expect(ts(cpu) > new Date(t).toISOString()).toBe(true);
  fireEvent.keyDown(cpu, { key: 'End' }); fireEvent.keyDown(cpu, { key: 'ArrowLeft' });
  expect(cpu.getAttribute('aria-valuetext')).toContain('CPU: Unavailable');
  expect(source[0].time).toBe(t);
  expect(region('CPU usage').innerHTML).not.toMatch(/NaN|Infinity/);
});
