import type { CollectionReturnValue, Core, Position } from 'cytoscape';

export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 8;
export const ZOOM_STEP = 1.25;
const clamp = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

export function fitElements(cy: Core, elements: CollectionReturnValue = cy.elements(), cap = 1.5) {
  const w = cy.width(), h = cy.height();
  if (elements.empty() || w < 2 || h < 2) return;
  const box = elements.boundingBox(); // includes labels, arrows and edge curves
  const pad = Math.min(54, w / 5, h / 5); // keep the floating controls clear
  const zoom = clamp(Math.min(cap, (w - 2 * pad) / box.w, (h - 2 * pad) / box.h));
  cy.viewport({zoom, pan: {x: (w - zoom * (box.x1 + box.x2)) / 2, y: (h - zoom * (box.y1 + box.y2)) / 2}});
}

export function bindZoom(cy: Core, mount: HTMLElement) {
  const stage = mount.parentElement!;
  const events = new AbortController();
  const capture = {capture: true, signal: events.signal};
  let pending: {zoom: number; pan: Position} | null = null;
  let frame = 0;
  function discard() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    pending = null;
  }
  function flush() {
    const next = pending;
    discard();
    if (next) cy.viewport(next);
  }
  // Any independent camera action supersedes stale wheel work (e.g. fit on
  // a scope change, drag-pan, or a native two-finger gesture).
  cy.on('viewport', discard);

  // Cytoscape owns touch pinch/pan and Safari's native gesture events. Take
  // ownership only of wheels, including the ctrl+wheel produced by trackpads.
  let multiTouch = false, nativeGesture = false;
  const onMap = (e: Event) => e.target instanceof Node && mount.contains(e.target);
  function touch(e: TouchEvent) {
    if (!onMap(e)) return;
    multiTouch = e.touches.length >= 2;
    if (multiTouch) flush();
  }
  for (const type of ['touchstart', 'touchend', 'touchcancel'] as const) {
    stage.addEventListener(type, touch, {...capture, passive: true});
  }
  stage.addEventListener('gesturestart', e => { if (onMap(e)) { flush(); nativeGesture = true; } }, capture);
  stage.addEventListener('gestureend', () => { nativeGesture = false; }, capture);
  stage.addEventListener('wheel', (e: WheelEvent) => {
    if (!onMap(e)) return;
    e.preventDefault();
    e.stopPropagation(); // intercept before the renderer's capture listener on mount
    if (multiTouch || nativeGesture || e.buttons || !e.deltaY) return;
    const rect = mount.getBoundingClientRect();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
    const exponent = -e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.0025);
    const prev = pending ?? {zoom: cy.zoom(), pan: cy.pan()};
    const zoom = clamp(prev.zoom * Math.exp(Math.max(-0.7, Math.min(0.7, exponent))));
    if (zoom === prev.zoom) return;
    const ratio = zoom / prev.zoom;
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    // Compose every sample about its own cursor, even when the pointer moved
    // between samples. Commit a single viewport per animation frame.
    pending = {zoom, pan: {x: x + (prev.pan.x - x) * ratio, y: y + (prev.pan.y - y) * ratio}};
    if (!frame) frame = requestAnimationFrame(flush);
  }, {...capture, passive: false});

  let lastWidth = cy.width(), lastHeight = cy.height();
  const observer = new ResizeObserver(() => {
    flush();
    cy.resize();
    const w = cy.width(), h = cy.height();
    if (!w || !h) return;
    // Preserve the model point under the viewport center on resize, including
    // expand/collapse. Fit is an explicit action, not a side effect of resize.
    if (lastWidth && lastHeight && (lastWidth !== w || lastHeight !== h)) {
      cy.panBy({x: (w - lastWidth) / 2, y: (h - lastHeight) / 2});
    }
    lastWidth = w; lastHeight = h;
  });
  observer.observe(mount);

  function centerZoom(to: (z: number) => number) {
    flush();
    cy.zoom({level: clamp(to(cy.zoom())), renderedPosition: {x: cy.width() / 2, y: cy.height() / 2}});
  }
  return {
    level: () => cy.zoom(),
    set: (z: number) => centerZoom(() => z),
    step: (factor: number) => centerZoom(z => z * factor),
    fit: () => fitElements(cy),
    fitSelection(id: string) {
      const el = cy.getElementById(id);
      if (!el.empty()) fitElements(cy, el.group() === 'nodes' ? el.closedNeighborhood() : el.union(el.connectedNodes()), 2.5);
    },
    subscribe(listener: () => void) {
      // Only the compact controls subscribe, never the graph or its layout.
      // Native pinch events may arrive faster than paint.
      let render = 0;
      const onZoom = () => {
        if (!render) render = requestAnimationFrame(() => { render = 0; listener(); });
      };
      cy.on('zoom', onZoom);
      return () => { cy.off('zoom', onZoom); cancelAnimationFrame(render); };
    },
    destroy() {
      events.abort();
      observer.disconnect();
      cy.off('viewport', discard);
      discard();
    },
  };
}
export type ZoomCamera = ReturnType<typeof bindZoom>;
