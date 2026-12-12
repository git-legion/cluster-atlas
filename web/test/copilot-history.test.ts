// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { useCopilotHistory } from '../src/copilot-history';
import type { AISession } from '../src/ai-providers';

const session: AISession = { provider: 'openai', model: 'm', apiKey: 'sk-test', baseUrl: 'https://test.example', enabled: true };
afterEach(cleanup);

it.each(['disable', 'destination', 'key'] as const)('retires all scopes and pending requests on %s and does not resurrect them', boundary => {
  const { result, rerender } = renderHook(({ connection }) => useCopilotHistory(connection), { initialProps: { connection: session } });
  const home = result.current.scope('ctx', 'shop'), elsewhere = result.current.scope('elsewhere', '');
  const first = home.conversations('m').active;
  const second = elsewhere.conversations('m').active;
  let a!: AbortController, b!: AbortController;
  act(() => {
    first.setDraft('private unfinished work');
    a = first.start()!;
    second.setDraft('pending in another context');
    b = second.start()!;
    home.conversations('m').newChat();
    home.conversations('m').active.setDraft('not sent');
  });
  const next = { ...session };
  if (boundary === 'disable') next.enabled = false;
  if (boundary === 'destination') next.baseUrl = 'https://changed.example';
  if (boundary === 'key') next.apiKey = 'sk-different';
  rerender({ connection: next });
  expect(a.signal.aborted && b.signal.aborted).toBe(true);
  first.finish(a, { user: { role: 'user', content: 'old turn' }, reply: { role: 'assistant', content: 'late' } });
  second.setDraft('a delayed update');
  expect([first.draft, second.draft, first.history.length]).toEqual(['', '', 0]);
  rerender({ connection: session });
  const list = result.current.scope('ctx', 'shop').conversations('m');
  expect(list.threads).toHaveLength(1);
  expect(list.active.draft).toBe('');
});

it('gives drafts a bounded single-line title without echoing a pasted key', () => {
  const { result } = renderHook(() => useCopilotHistory(session));
  const thread = result.current.scope('ctx', 'shop').conversations('m').active;
  thread.setDraft(` my\n  question ${'🌙'.repeat(100)}`);
  expect(thread.title(session.apiKey)).toMatch(/^Chat 1 · Draft: my question 🌙+…$/u);
  thread.setDraft(`why was ${session.apiKey} rejected?`);
  expect(thread.title(session.apiKey)).toBe('Chat 1');
});
