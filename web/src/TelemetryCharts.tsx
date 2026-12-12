import { memo, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Activity, AudioLines, Cpu, MemoryStick, type LucideIcon } from 'lucide-react';
import './telemetry-charts.css';

export type TelemetryPoint = { time: number; cpuMilli: number | null; memoryBytes: number | null };
export type ActivityPoint = { time: number; normal: number | null; warning: number | null; logs: number | null };
type Props = { samples: TelemetryPoint[]; activity?: ActivityPoint[]; simulated: boolean };
type Frame = { time: number; values: (number | null)[] };
type Series = { label: string; tone: string; format: (value: number) => string };
type Dot = { x: number; y: number; time: number };
type Ink = { dots: Dot[]; line: string; fill: string; arrival: string; stems: string; peak: number };

const LIMIT = 180, LEFT = 2, RIGHT = 98, TOP = 10, BASE = 90;
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const quantity = (n: number) => n > 0 && n < 0.01 ? '<0.01' : number.format(n);
const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const stamp = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23' });
const cpu: Series[] = [{ label: 'CPU', tone: 'cpu', format: n => `${quantity(n)} mCPU` }];
const memory: Series[] = [{ label: 'Memory', tone: 'memory', format: n =>
  n >= 2 ** 30 ? `${quantity(n / 2 ** 30)} GiB` : `${quantity(n / 2 ** 20)} MiB` }];
const counts: Series[] = [
  { label: 'Normal events', tone: 'normal', format: n => number.format(n) },
  { label: 'Warning events', tone: 'warning', format: n => number.format(n) },
  { label: 'Log lines', tone: 'logs', format: n => number.format(n) },
];
const reading = (s: Series, n: number | null | undefined) => n == null ? 'Unavailable' : s.format(n);

function history<T extends { time: number }>(points: T[], read: (p: T) => Frame['values']): Frame[] {
  // Poll history is appended in arrival order. Cap work even for a caller with an unbounded buffer.
  const frames = new Map<number, Frame>();
  for (const p of points.slice(-LIMIT)) {
    if (!Number.isFinite(p.time) || Math.abs(p.time) > 8.64e15) continue;
    frames.set(p.time, { time: p.time, values: read(p).map(v => v != null && Number.isFinite(v) && v >= 0 ? v : null) });
  }
  return [...frames.values()].sort((a, b) => a.time - b.time);
}

function position(time: number, first: number, last: number) {
  return first === last ? 50 : LEFT + (RIGHT - LEFT) * (time - first) / (last - first);
}

function nearest(frames: Frame[], time: number) {
  let lo = 0, hi = frames.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (frames[mid].time < time) lo = mid + 1; else hi = mid;
  }
  return lo && time - frames[lo - 1].time < frames[lo].time - time ? lo - 1 : lo;
}

// Cubic controls stay within the two observations' bounding box: rounded transitions, no false peaks.
// Each null ends a segment, including its area fill. A solitary observation is a dot, not a line.
function makeInk(frames: Frame[], channel: number, discrete: boolean): Ink {
  const dots: Dot[] = [], lines: string[] = [], fills: string[] = [], stems: string[] = [];
  const peak = frames.reduce((max, f) => Math.max(max, f.values[channel] ?? 0), 0);
  let run: Dot[] = [], arrival = '';
  function flush() {
    if (run.length > 1) {
      let d = `M${run[0].x},${run[0].y}`;
      for (let i = 1; i < run.length; i++) {
        const a = run[i - 1], b = run[i], mid = +((a.x + b.x) / 2).toFixed(3);
        const segment = `C${mid},${a.y} ${mid},${b.y} ${b.x},${b.y}`;
        d += segment;
        if (b.time === frames.at(-1)?.time) arrival = `M${a.x},${a.y}${segment}`;
      }
      lines.push(d);
      fills.push(`${d}V${BASE}H${run[0].x}Z`);
    }
    run = [];
  }
  for (const f of frames) {
    const v = f.values[channel];
    if (v == null) { flush(); continue; }
    const x = +position(f.time, frames[0].time, frames[frames.length - 1].time).toFixed(3);
    const y = +(BASE - (BASE - TOP) * (v / (peak || 1))).toFixed(3);
    const dot = { x, y, time: f.time };
    dots.push(dot);
    if (discrete) stems.push(`M${x},${BASE}V${y}`); else run.push(dot);
  }
  flush();
  return { dots, peak, line: lines.join(''), fill: fills.join(''), arrival, stems: stems.join('') };
}

const PlotInk = memo(function PlotInk({ ink, id, latest }: { ink: Ink; id: string; latest?: number }) {
  const last = ink.dots.at(-1);
  return <>
    <defs><linearGradient id={id} x1="0" x2="0" y1="0" y2="1" gradientUnits="objectBoundingBox">
      <stop stopColor="currentColor" stopOpacity=".33"/><stop offset="1" stopColor="currentColor" stopOpacity=".015"/>
    </linearGradient></defs>
    {[TOP, 50, BASE].map(y => <line key={y} x1={`${LEFT}%`} x2={`${RIGHT}%`} y1={`${y}%`} y2={`${y}%`} className="tc-rule"/>)}
    <svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
      {ink.fill && <path d={ink.fill} fill={`url(#${id})`}/>}
      {ink.line && <path className="tc-line" d={ink.line} vectorEffect="non-scaling-stroke"/>}
      {ink.arrival && <path key={latest} className="tc-arrival" d={ink.arrival} pathLength="1" vectorEffect="non-scaling-stroke"/>}
      {ink.stems && <path className="tc-stems" d={ink.stems} vectorEffect="non-scaling-stroke"/>}
    </svg>
    {ink.dots.map(d => <circle className="tc-dot" key={d.time} cx={`${d.x}%`} cy={`${d.y}%`} r={ink.dots.length > 50 ? 1.5 : 2.4}/>)}
    {last && last.time === latest && <g key={latest} className="tc-tip-dot">
      <circle cx={`${last.x}%`} cy={`${last.y}%`} r="6" fillOpacity=".18"/>
      <circle cx={`${last.x}%`} cy={`${last.y}%`} r="3"/>
    </g>}
  </>;
});

function Chart({ title, icon: Icon, caption, frames, series }: {
  title: string; icon: LucideIcon; caption: string; frames: Frame[]; series: Series[];
}) {
  const id = useId(), plot = useRef<SVGSVGElement>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const end = frames.length - 1, latest = frames[end], discrete = series.length > 1;
  const inks = useMemo(() => series.map((_, i) => makeInk(frames, i, discrete)), [frames, series, discrete]);
  const active = picked != null && latest ? nearest(frames, picked) : null;
  const frame = active != null ? frames[active] : undefined;
  const x = frame ? position(frame.time, frames[0].time, latest.time) : 0;
  const inspected = frame ?? latest;
  const spoken = inspected ? [stamp.format(inspected.time), ...series.map((s, i) => `${s.label}: ${reading(s, inspected.values[i])}`)].join('; ') : undefined;
  const describe = (e: PointerEvent<HTMLDivElement>) => {
    const rect = plot.current?.getBoundingClientRect();
    if (!latest || !rect?.width || !Number.isFinite(e.clientX)) return;
    const ratio = ((e.clientX - rect.left) / rect.width * 100 - LEFT) / (RIGHT - LEFT);
    const time = frames[0].time + ratio * (latest.time - frames[0].time);
    setPicked(frames[nearest(frames, time)].time);
  };
  const key = (e: KeyboardEvent) => {
    const i = active ?? end;
    const next = { ArrowRight: i + 1, ArrowUp: i + 1, ArrowLeft: i - 1, ArrowDown: i - 1, Home: 0, End: end }[e.key];
    if (e.key === 'Escape') { e.preventDefault(); setPicked(null); }
    else if (next != null) { e.preventDefault(); setPicked(frames[Math.max(0, Math.min(end, next))].time); }
  };
  return <section className={`tc-card${discrete ? ' tc-activity' : ''}`} data-tone={discrete ? 'logs' : series[0].tone} aria-labelledby={`${id}-title`}>
    <div className="tc-head">
      <div className="tc-title"><span className="tc-icon"><Icon aria-hidden="true"/></span><h5 id={`${id}-title`}>{title}</h5></div>
      {!discrete && <div className="tc-reading"><span>Latest</span><strong>{latest?.values[0] != null ? series[0].format(latest.values[0]) : <><span aria-hidden="true">—</span><span className="sr-only">Unavailable</span></>}</strong></div>}
    </div>
    <p className="tc-caption">{caption}</p>
    {!latest ? <div className="tc-empty"><AudioLines aria-hidden="true"/>No samples yet</div> :
      <div className="tc-inspector" role="slider" tabIndex={0} aria-label={`Inspect ${title}`} aria-describedby={`${id}-help`}
        aria-valuemin={1} aria-valuemax={frames.length} aria-valuenow={(active ?? end) + 1} aria-valuetext={spoken}
        onFocus={() => setPicked(p => p ?? latest.time)} onBlur={() => setPicked(null)} onKeyDown={key}
        onPointerMove={describe} onPointerDown={e => { e.currentTarget.focus({ preventScroll: true }); describe(e); }}
        onPointerLeave={e => { if (e.pointerType !== 'touch' && e.currentTarget !== document.activeElement) setPicked(null); }}>
        <span className="sr-only" id={`${id}-help`}>Use arrow keys to inspect samples. Home and End select the first and last sample. Escape dismisses the tooltip.</span>
        {series.map((s, i) => {
          const ink = inks[i], value = frame?.values[i], empty = !ink.dots.length;
          return <div className="tc-lane" key={s.tone} data-tone={s.tone}>
            {discrete && <div className="tc-lane-title"><b><i/>{s.label}</b><span>Latest <strong>{reading(s, latest.values[i])}</strong></span></div>}
            <div className="tc-track">
              <div className="tc-scale" aria-hidden="true"><span>{ink.peak > 0 ? s.format(ink.peak) : ''}</span><span>{empty ? '' : '0'}</span></div>
              <div className="tc-plot">
                <svg className="tc-wave" aria-hidden="true" ref={i === 0 ? plot : undefined}>
                  <PlotInk ink={ink} id={`${id}-fill-${i}`} latest={latest.time}/>
                  {frame && <>
                    <line x1={`${x}%`} x2={`${x}%`} y1="0" y2="100%" className="tc-cursor"/>
                    {value != null && <circle className="tc-selected" cx={`${x}%`} cy={`${BASE - (BASE - TOP) * (value / (ink.peak || 1))}%`} r="4"/>}
                  </>}
                </svg>
                {empty && <span className="tc-unavailable">No readings</span>}
              </div>
            </div>
          </div>;
        })}
        <div className={`tc-times${end === 0 ? ' tc-single' : ''}`} aria-hidden="true">
          <time dateTime={new Date(frames[0].time).toISOString()}>{clock.format(frames[0].time)}</time>
          {end > 0 && <time dateTime={new Date(latest.time).toISOString()}>{clock.format(latest.time)}</time>}
        </div>
        {frame && <div role="tooltip" className={`tc-tooltip ${x < 50 ? 'tc-right' : 'tc-left'}`}>
          <time dateTime={new Date(frame.time).toISOString()}>{stamp.format(frame.time)}</time>
          {series.map((s, i) => <div data-tone={s.tone} key={s.tone}><span><i/>{s.label}</span><strong>{reading(s, frame.values[i])}</strong></div>)}
        </div>}
      </div>}
  </section>;
}

export function TelemetryCharts({ samples, activity, simulated }: Props) {
  const cpuFrames = useMemo(() => history(samples, p => [p.cpuMilli]), [samples]);
  const memoryFrames = useMemo(() => history(samples, p => [p.memoryBytes]), [samples]);
  const activityFrames = useMemo(() => activity ? history(activity, p => [p.normal, p.warning, p.logs]) : [], [activity]);
  return <section className="tc-dashboard" aria-label="Telemetry charts">
    <div className="tc-strip"><span><Activity aria-hidden="true"/>Signal history</span><small>{simulated ? 'Simulated' : 'Observed'}</small></div>
    <div className="tc-grid">
      <Chart title="CPU usage" icon={Cpu} caption="Usage in millicores" frames={cpuFrames} series={cpu}/>
      <Chart title="Memory usage" icon={MemoryStick} caption="Usage in MiB and GiB" frames={memoryFrames} series={memory}/>
      {activity && <Chart title="Activity per poll" icon={AudioLines} caption="Newly observed Normal events, Warning events and lines in the selected container’s log tail. Counts per poll, not rates." frames={activityFrames} series={counts}/>}
    </div>
    {(cpuFrames.length > 0 || activityFrames.length > 0) && <p className="tc-hint">Hover, tap or use the arrow keys to inspect a sample.</p>}
  </section>;
}
