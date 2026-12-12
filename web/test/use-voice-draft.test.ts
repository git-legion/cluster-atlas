// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useVoiceDraft } from '../src/use-voice-draft';

const words = (transcript: string, isFinal = true) => ({ isFinal, 0: { transcript } });
const speech = (...results: ReturnType<typeof words>[]) => ({ resultIndex: 0, results });

class Recognition {
  continuous = false;
  interimResults = true;
  onresult: ((event: ReturnType<typeof speech>) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  start = vi.fn();
  stop = vi.fn();
  abort = vi.fn();
}

function installSpeech() {
  const cycles: Recognition[] = [];
  vi.stubGlobal('SpeechRecognition', class extends Recognition {
    constructor() { super(); cycles.push(this); }
  });
  return cycles;
}

function mountVoice() {
  const view = renderHook(({ visible }) => {
    const [draft, setDraft] = useState('Typed');
    return { ...useVoiceDraft(setDraft, visible), draft, setDraft };
  }, { initialProps: { visible: true } });
  return { ...view, toggle: () => act(() => view.result.current.toggle()) };
}
const nextCycle = () => act(() => { vi.advanceTimersToNextTimer(); });
const waitPastRetries = () => act(() => { vi.advanceTimersByTime(60_000); });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('continues across browser ends; delivers each final result index once, including while Stop drains', () => {
  const cycles = installSpeech(), view = mountVoice();
  expect(cycles).toHaveLength(0);
  view.toggle();
  const [first] = cycles;
  expect(first.start).toHaveBeenCalledOnce();
  expect(first.continuous).toBe(true);
  expect(first.interimResults).toBe(false);
  expect(view.result.current.status).toMatch(/press stop when finished/i);

  const oldResult = first.onresult!, oldError = first.onerror!, oldEnd = first.onend!;
  act(() => {
    oldResult(speech(words('one'), words('maybe', false)));
    oldResult({ resultIndex: 1, results: [words('one'), words('two')] });
    oldResult(speech(words('one'), words('two')));
    oldEnd();
  });
  expect(view.result.current.draft).toBe('Typed one two');
  expect(view.result.current.phase).toBe('listening');
  expect(cycles).toHaveLength(1);
  act(() => view.result.current.setDraft('Edited\n'));
  nextCycle();
  const second = cycles[1];
  expect(second.start).toHaveBeenCalledOnce();
  const final = second.onresult!, end = second.onend!;
  act(() => {
    oldResult(speech(words('stale')));
    oldError({ error: 'network' });
    oldEnd();
    final(speech(words('one')));
  });
  view.toggle();
  expect(view.result.current.phase).toBe('stopping');
  view.toggle();
  expect(second.stop).toHaveBeenCalledOnce();
  act(() => {
    final(speech(words('one'), words('one'))); // Same spoken word, separate final index.
    final(speech(words('one'), words('one')));
    end();
    final(speech(words('late')));
    end();
  });
  waitPastRetries();
  expect(view.result.current.draft).toBe('Edited\none one');
  expect(view.result.current.phase).toBe('idle');
  expect(cycles).toHaveLength(2);
});

it('backs off repeated empty cycles up to a bounded delay, resetting after speech', () => {
  const cycles = installSpeech(), view = mountVoice();
  view.toggle();
  const delays: number[] = [];
  for (let i = 0; i < 10; i++) {
    const cycle = cycles[i], end = cycle.onend!;
    if (i % 2 === 0) act(() => { cycle.onerror!({ error: 'no-speech' }); end(); });
    else act(end);
    expect(view.result.current.phase).toBe('listening');
    expect(cycles).toHaveLength(i + 1);
    expect(vi.getTimerCount()).toBe(1);
    const start = Date.now();
    nextCycle();
    delays.push(Date.now() - start);
  }
  expect(delays[0]).toBeGreaterThan(0);
  expect(delays[1]).toBeGreaterThan(delays[0]);
  expect(delays.at(-1)).toBe(delays.at(-2));
  expect(Math.max(...delays)).toBeLessThanOrEqual(5000);
  act(() => { cycles[10].onresult!(speech(words('back'))); cycles[10].onend!(); });
  const start = Date.now();
  nextCycle();
  expect(Date.now() - start).toBe(delays[0]);
  expect(view.result.current.draft).toBe('Typed back');
});

it('Stop between cycles cancels the queued restart without interfering with a fresh press', () => {
  const cycles = installSpeech(), view = mountVoice();
  view.toggle();
  const { onresult: result, onend: end, onerror: error } = cycles[0];
  act(() => error!({ error: 'no-speech' })); // Some implementations never deliver the matching end.
  view.toggle();
  expect(view.result.current.phase).toBe('idle');
  expect(vi.getTimerCount()).toBe(0);
  view.toggle();
  act(() => { result!(speech(words('stale'))); end!(); error!({ error: 'not-allowed' }); });
  waitPastRetries();
  expect(cycles).toHaveLength(2);
  expect(view.result.current.phase).toBe('listening');
  expect(view.result.current.draft).toBe('Typed');
});

it('cannot deliver old results into either draft when the owner changes during Stop', () => {
  const cycles = installSpeech(), original = vi.fn(), replacement = vi.fn();
  const view = renderHook(({ owner }) => useVoiceDraft(owner, true), { initialProps: { owner: original } });
  act(view.result.current.toggle);
  const late = cycles[0].onresult!, end = cycles[0].onend!;
  act(view.result.current.toggle);
  view.rerender({ owner: replacement });
  act(() => { late(speech(words('stale'))); end(); });
  waitPastRetries();
  expect(cycles[0].abort).toHaveBeenCalledOnce();
  expect(cycles).toHaveLength(1);
  expect(view.result.current.phase).toBe('idle');
  expect(original).not.toHaveBeenCalled();
  expect(replacement).not.toHaveBeenCalled();
});

it.each(['discard', 'panel', 'tab', 'pagehide', 'unmount'] as const)(
  'invalidates an active microphone and a queued restart on %s', reason => {
    for (const waiting of [false, true]) {
      const cycles = installSpeech(), view = mountVoice();
      view.toggle();
      const r = cycles[0], late = r.onresult!, end = r.onend!, error = r.onerror!;
      if (waiting) act(end);
      if (reason === 'discard') act(view.result.current.discard); // Same path as Send.
      if (reason === 'panel') view.rerender({ visible: false });
      if (reason === 'tab') {
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        view.toggle(); // A hidden document cannot start a fresh session either.
        hidden.mockRestore();
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      }
      if (reason === 'pagehide') act(() => { window.dispatchEvent(new Event('pagehide')); });
      if (reason === 'unmount') view.unmount();
      expect(r.abort).toHaveBeenCalledTimes(waiting ? 0 : 1);
      expect(r.onresult).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      act(() => { late(speech(words('late'))); error({ error: 'no-speech' }); end(); });
      if (reason === 'panel') view.rerender({ visible: true });
      waitPastRetries();
      expect(cycles).toHaveLength(1);
      if (reason !== 'unmount') {
        expect(view.result.current.phase).toBe('idle');
        expect(view.result.current.draft).toBe('Typed');
        view.unmount();
      }
    }
  },
);

it.each([
  ['not-allowed', /permission/], ['service-not-allowed', /permission/], ['audio-capture', /microphone/i],
  ['network', /could not be reached/], ['language-not-supported', /unavailable/], ['unknown', /unavailable/],
] as const)('halts on %s, including its trailing end event', (code, message) => {
  const cycles = installSpeech(), view = mountVoice();
  view.toggle();
  act(cycles[0].onend!);
  nextCycle();
  const r = cycles[1], end = r.onend!, late = r.onresult!;
  act(() => { r.onerror!({ error: code }); end(); late(speech(words('late'))); });
  expect(view.result.current.phase).toBe('idle');
  expect(view.result.current.status).toMatch(message);
  waitPastRetries();
  expect(cycles).toHaveLength(2);
  expect(view.result.current.draft).toBe('Typed');
});

it('leaves the draft editable on unsupported browsers and when start throws', () => {
  const view = mountVoice();
  expect(view.result.current.supported).toBe(false);
  view.toggle();
  expect(view.result.current.phase).toBe('idle');
  vi.stubGlobal('webkitSpeechRecognition', class extends Recognition {
    start = vi.fn(() => { throw new DOMException('Denied', 'NotAllowedError'); });
  });
  view.rerender({ visible: true });
  view.toggle();
  expect(view.result.current.supported).toBe(true);
  expect(view.result.current.phase).toBe('idle');
  expect(view.result.current.status).toMatch(/permission/);
  expect(vi.getTimerCount()).toBe(0);
  act(() => view.result.current.setDraft('Still editable'));
  expect(view.result.current.draft).toBe('Still editable');
});
