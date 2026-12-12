import { components, zones, type ComponentId, type Hop } from './command-flow';

type Box = { x: number; y: number; w: number; h: number };
type Pin = Box & { id: ComponentId; zone: number; row: number; col: number };
export type Layout = ReturnType<typeof mapLayout>;

// Allocate real card-sized hit targets. On narrow cards the three columns
// become stacked swimlanes; small screens don't get a scaled-down SVG.
export function mapLayout(width: number, ids: ComponentId[]) {
  const stacked = width < 525, pad = 13, gap = 10, h = 47, pitch = 60;
  const laneWidth = stacked ? width - 4 : (width - 4 - 2 * gap) / 3;
  const cols = stacked ? Math.max(1, Math.min(3, Math.floor((laneWidth - 2 * pad + gap) / 106))) : 1;
  const cardWidth = (laneWidth - 2 * pad - (cols - 1) * gap) / cols;
  let bottom = 0;
  const pins: Partial<Record<ComponentId, Pin>> = {};
  const lanes = zones.map((name, zone) => {
    const members = ids.filter(id => components[id][0] === zone);
    const rows = Math.ceil(members.length / cols);
    const x = stacked ? 2 : 2 + zone * (laneWidth + gap), y = stacked ? bottom + 2 : 2;
    const lane = { name, x, y, w: laneWidth, h: 38 + rows * pitch };
    members.forEach((id, i) => {
      const row = Math.floor(i / cols), col = i % cols;
      pins[id] = { id, zone, row, col, x: x + pad + col * (cardWidth + gap), y: y + 34 + row * pitch, w: cardWidth, h };
    });
    bottom = Math.max(bottom, y + lane.h + gap);
    return lane;
  });
  if (!stacked) lanes.forEach(lane => { lane.h = bottom - gap - lane.y; });
  return { stacked, width, height: bottom - gap + 2, lanes, pins };
}

type Point = [number, number];
// Round orthogonal turns without changing the actual endpoints.
function path(points: Point[]) {
  const ps = points.filter(([x, y], i) => !i || x !== points[i - 1][0] || y !== points[i - 1][1]);
  let d = `M ${ps[0].join(' ')}`;
  for (let i = 1; i < ps.length - 1; i++) {
    const [x, y] = ps[i], [a, b] = ps[i - 1], [c, e] = ps[i + 1];
    const r = Math.min(6, Math.hypot(x - a, y - b) / 2, Math.hypot(x - c, y - e) / 2);
    d += ` L ${x + Math.sign(a - x) * r} ${y + Math.sign(b - y) * r} Q ${x} ${y} ${x + Math.sign(c - x) * r} ${y + Math.sign(e - y) * r}`;
  }
  return `${d} L ${ps[ps.length - 1].join(' ')}`;
}

export function wire(layout: Layout, { from, to }: Hop) {
  const a = layout.pins[from]!, b = layout.pins[to]!;
  const ax = a.x + a.w / 2, bx = b.x + b.w / 2, ay = a.y + a.h / 2, by = b.y + b.h / 2;
  if (!layout.stacked && a.zone !== b.zone || layout.stacked && a.zone === b.zone && a.row === b.row && Math.abs(a.col - b.col) === 1) {
    const east = ax < bx, sx = east ? a.x + a.w : a.x, tx = east ? b.x : b.x + b.w;
    return path([[sx, ay], [(sx + tx) / 2, ay], [(sx + tx) / 2, by], [tx, by]]);
  }
  if (a.zone === b.zone && Math.abs(a.row - b.row) === 1) {
    const south = ay < by, sy = south ? a.y + a.h : a.y, ty = south ? b.y : b.y + b.h;
    return path([[ax, sy], [ax, (sy + ty) / 2], [bx, (sy + ty) / 2], [bx, ty]]);
  }
  if (!layout.stacked) {
    const side = a.x + a.w, rail = side + 7;
    return path([[side, ay], [rail, ay], [rail, by], [side, by]]);
  }
  // Use the outer margin and row gutters to avoid crossing cards even when
  // the source and destination are several rows (or entire zones) apart.
  const rail = layout.width - 6, sy = a.y + a.h, ty = b.y + b.h;
  return path([[ax, sy], [ax, sy + 6], [rail, sy + 6], [rail, ty + 6], [bx, ty + 6], [bx, ty]]);
}
