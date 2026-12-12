// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PlaygroundTerminal } from '../src/PlaygroundTerminal';

const target = { context: 'team/west', namespace: 'shop', pod: 'cart-0', container: 'web', shell: 'sh', uid: 'pod-1', unavailable: '' };
const { dispose } = vi.hoisted(() => ({ dispose: vi.fn() }));
vi.mock('@xterm/xterm', () => ({ Terminal: class {
  textarea = document.createElement('textarea');
  cols = 90; rows = 24;
  constructor(public options: object) {}
  open(el: HTMLElement) { el.append(this.textarea); }
  focus() { this.textarea.focus(); }
  dispose = dispose;
  loadAddon() {}
  attachCustomKeyEventHandler() {}
  onData() { return { dispose() {} }; }
  onResize() { return { dispose() {} }; }
} }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));
class Socket {
  static OPEN = 1; static CLOSING = 2; static all: Socket[] = [];
  readyState = Socket.OPEN; send = vi.fn(); close = vi.fn(() => { this.readyState = 3; });
  onmessage: ((ev: { data: string }) => void) | null = null;
  constructor(public url: string) { Socket.all.push(this); }
  frame(data: object) { act(() => this.onmessage?.({ data: JSON.stringify(data) })); }
}
beforeEach(() => { vi.stubGlobal('WebSocket', Socket); });
afterEach(() => { cleanup(); Socket.all = []; vi.clearAllMocks(); vi.unstubAllGlobals(); });

it('opens one pinned session on an intentional mount in StrictMode and keeps it across refreshes', async () => {
  const component = (uid = target.uid) => <StrictMode><PlaygroundTerminal {...target} uid={uid} autoConnect/></StrictMode>;
  const view = render(component());
  await waitFor(() => expect(Socket.all).toHaveLength(1));
  const [ws] = Socket.all;
  expect(Object.fromEntries(new URL(ws.url).searchParams)).toEqual({
    context: 'team/west', namespace: 'shop', pod: 'cart-0', container: 'web', shell: 'sh', uid: 'pod-1',
  });
  ws.frame({ type: 'ready' });
  expect(document.activeElement).toBe(screen.getByRole('textbox'));
  view.rerender(component());
  expect(ws.close).not.toHaveBeenCalled();
  ws.frame({ type: 'exit', code: 0 });
  view.rerender(component());
  await vi.dynamicImportSettled();
  expect(Socket.all).toHaveLength(1);
  expect(ws.close).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Connect terminal' }));
  await waitFor(() => expect(Socket.all).toHaveLength(2));
  // Even if an unkeyed caller changes identity or availability, never retarget.
  view.rerender(component('pod-2'));
  expect(Socket.all[1].close).toHaveBeenCalledOnce();
  view.rerender(component());
  await vi.dynamicImportSettled();
  expect(Socket.all).toHaveLength(2);
  expect(screen.queryByLabelText('Interactive terminal')).toBeNull();
  view.unmount();
  expect(dispose).toHaveBeenCalledTimes(2);
});

it('treats autoConnect only as a mount intent, not an instruction on subsequent data changes', async () => {
  const view = render(<PlaygroundTerminal {...target}/>);
  view.rerender(<PlaygroundTerminal {...target} autoConnect/>);
  await vi.dynamicImportSettled();
  expect(Socket.all).toHaveLength(0);
  view.rerender(<PlaygroundTerminal key="different" {...target} unavailable="Pod unavailable" autoConnect/>);
  view.rerender(<PlaygroundTerminal key="different" {...target} autoConnect/>);
  await vi.dynamicImportSettled();
  expect(Socket.all).toHaveLength(0);
});

it('keeps focus where the user moved it and tears down the open session on unmount', async () => {
  const view = render(<><button>Other control</button><PlaygroundTerminal {...target} autoConnect/></>);
  await waitFor(() => expect(Socket.all).toHaveLength(1));
  const elsewhere = screen.getByRole('button', { name: 'Other control' });
  elsewhere.focus();
  const [ws] = Socket.all;
  ws.frame({ type: 'ready' });
  expect(document.activeElement).toBe(elsewhere);
  view.unmount();
  expect(ws.onmessage).toBeNull();
  expect(ws.close).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
});

it('cancels a pending connection when unmounted before xterm loads', async () => {
  const view = render(<StrictMode><PlaygroundTerminal {...target} autoConnect/></StrictMode>);
  view.unmount();
  await vi.dynamicImportSettled();
  expect(Socket.all).toHaveLength(0);
});
