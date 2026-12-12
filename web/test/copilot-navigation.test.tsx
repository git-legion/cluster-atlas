// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import App from '../src/App';
import { DEMO } from '../src/model';

// Keep real app navigation, namespace selection, lazy Copilot mount/unmount,
// provider catalog verification and the fetch boundary. No Kubernetes is needed.
const inventory = vi.hoisted(() => ({ missing: false }));
vi.mock('../src/live', () => {
  const pod = { id: 'resource-one', name: 'cart', kind: 'Pod', namespace: 'shop', apiVersion: 'v1', status: 'Ready', labels: {}, manifest: {} };
  const snapshot = { nodes: [pod], edges: [], warnings: [], updatedAt: '' };
  const empty = { ...snapshot, nodes: [] };
  return {
    useContexts: () => ({ contexts: [], demo: '__demo__', warning: '', retry: vi.fn() }),
    useSnapshot: () => ({ snapshot: inventory.missing ? empty : snapshot, phase: 'static', error: '', warnings: [], refresh: vi.fn() }),
    useTheme: () => ({ theme: 'light', dark: false, setTheme: vi.fn() }),
  };
});
vi.mock('../src/NamespaceHome', () => ({ NamespaceHome: () => null }));
vi.mock('../src/Monitor', () => ({ Monitor: () => null }));
afterEach(() => {
  cleanup();
  inventory.missing = false;
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('restores active chat, resource, completed background replies and drafts across Home and Monitor, but not a reload', async () => {
  const key = 'sk-navigation-test', provider = { id: 'openai', name: 'OpenAI', baseUrl: 'https://openai.example/v1', requiresKey: true, model: 'gpt-test' };
  const json = (body: unknown) => new Response(JSON.stringify(body));
  let finish!: (value: Response) => void;
  const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(json({ reply: 'First answer' }))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(json({ reply: 'Second answer' }));
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url === '/api/ai/providers') return Promise.resolve(json({ providers: [provider] }));
    if (url.startsWith('/api/ai/chat?')) return send(url, init);
    throw new Error(`Unexpected request: ${url}`);
  });
  const stored = vi.spyOn(Storage.prototype, 'setItem');
  window.history.replaceState(null, '', '/?view=ai');
  const app = render(<App/>);
  const navigate = (name: string) => fireEvent.click(within(screen.getByRole('navigation', { name: 'Workspace views' })).getByRole('button', { name, exact: true }));
  const change = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
  const button = (name: string) => screen.getByRole('button', { name, exact: true });
  const composer = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Your question' });
  const picker = () => screen.getByLabelText<HTMLSelectElement>('Conversation', { selector: 'select' });
  const focus = () => screen.getByRole<HTMLSelectElement>('combobox', { name: /Resource focus/ });
  const enable = async () => {
    const field = await screen.findByLabelText<HTMLInputElement>('OpenAI API key', {}, {timeout:5000}); // Includes the first lazy chunk import.
    expect(field.value).toBe('');
    change(field, key);
    fireEvent.click(button('Enable Cluster Copilot'));
  };
  const ask = (text: string) => { change(composer(), text); fireEvent.click(button('Send')); };

  await enable();
  change(screen.getByLabelText('Namespace', { selector: 'input' }), 'shop');
  fireEvent.click(button('Apply namespace'));
  await screen.findByLabelText('Your question');
  change(focus(), 'resource-one');
  ask('Diagnose cart');
  await screen.findByText('First answer');
  ask('Still working?');
  // Start another thread while the original request is outstanding.
  fireEvent.click(button('New chat'));
  expect(Array.from(picker().options, o => o.textContent)).toEqual(['Chat 1 · Diagnose cart', 'Chat 2']);
  expect(composer().value).toBe('');
  expect(within(screen.getByRole('log')).queryByText('First answer')).toBeNull();
  change(composer(), 'Second chat draft');
  navigate('Home');
  await screen.findByRole('heading', { name: 'Namespace home' });
  navigate('Monitor');
  await screen.findByRole('heading', { name: 'Workload monitor' });
  expect(send.mock.calls[1][1].signal?.aborted).toBe(false);
  await act(async () => finish(json({ reply: 'Background answer' })));
  navigate('Cluster Copilot');
  await screen.findByLabelText('Your question');
  expect(focus().value).toBe('resource-one');
  expect(picker().value).toBe('2');
  expect(composer().value).toBe('Second chat draft');
  expect(within(screen.getByRole('log')).queryByText('Background answer')).toBeNull();
  change(picker(), '1');
  expect(composer().value).toBe('');
  expect(within(screen.getByRole('log')).getByText('Background answer')).toBeTruthy();
  expect(within(screen.getByRole('log')).getByText('First answer')).toBeTruthy();
  change(picker(), '2');
  expect(composer().value).toBe('Second chat draft');
  fireEvent.click(button('Send'));
  await screen.findByText('Second answer');
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2][0]).toBe(`/api/ai/chat?context=${DEMO}&namespace=shop`);
  expect(JSON.parse(String(send.mock.calls[2][1].body))).toMatchObject({
    resourceId: 'resource-one', messages: [{ role: 'user', content: 'Second chat draft' }],
  });
  expect(stored).not.toHaveBeenCalled();
  expect(window.location.search).toBe('?view=ai');
  // The entire deletion and recreation occur while Copilot is unmounted.
  // A snapshot without a UID cannot distinguish the two resources on return.
  navigate('Home');
  inventory.missing = true;
  navigate('Monitor');
  inventory.missing = false;
  navigate('Cluster Copilot');
  await screen.findByText('Read-only archive · Pod / cart · shop');
  expect(within(screen.getByRole('log')).getByText('Second answer')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  change(focus(), 'resource-one');
  expect(composer().value).toBe('');
  expect(screen.getByRole('log').querySelector('article')).toBeNull();
  app.unmount();
  render(<App/>);
  await enable();
  change(screen.getByLabelText('Namespace', { selector: 'input' }), 'shop');
  fireEvent.click(button('Apply namespace'));
  await screen.findByLabelText('Your question');
  change(focus(), 'resource-one');
  expect(picker().options).toHaveLength(1);
  expect(screen.getByRole('log').querySelector('article')).toBeNull();
});
