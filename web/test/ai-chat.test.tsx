// @vitest-environment jsdom
import { useState, type ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AIChat } from '../src/AIChat';
import { type AIProvider, type AISession } from '../src/ai-providers';
import { useCopilotHistory } from '../src/copilot-history';
import { DEMO, type Resource } from '../src/model';

const KEY = 'sk-unit-test-only';
const catalog: AIProvider[] = [
  { id: 'openai', name: 'OpenAI', model: 'gpt-test', baseUrl: 'https://openai.example/v1', requiresKey: true },
  { id: 'anthropic', name: 'Anthropic', model: 'claude-test', baseUrl: 'https://anthropic.example/v1', requiresKey: true },
  { id: 'gemini', name: 'Google Gemini', model: 'gemini-test', baseUrl: 'https://gemini.example/v1beta', requiresKey: true },
  { id: 'ollama-cloud', name: 'Ollama Cloud', model: 'test:cloud', baseUrl: 'https://ollama.example/v1', requiresKey: true },
  { id: 'ollama-local', name: 'Local Ollama', model: 'test:latest', baseUrl: 'http://127.0.0.1:11434/v1', requiresKey: false },
  { id: 'openrouter', name: 'OpenRouter', model: 'org/model:free', baseUrl: 'https://router.example/api/v1', requiresKey: true },
  { id: 'litellm', name: 'LiteLLM', model: '', baseUrl: 'https://proxy.example/llm', requiresKey: true },
];
const pod: Resource = {
  id: 'resource-one', name: 'cart', kind: 'Pod', namespace: 'shop', apiVersion: 'v1', status: 'Pending',
  labels: { internal: 'not-for-chat' }, manifest: { data: { password: 'not-for-chat' } },
};
const defaults = { context: 'local/team & dev', namespace: 'shop', resources: [pod], onReviewYAML: vi.fn() };
const plan = {
  id: 'opaque-plan-id', operation: 'patch', apiVersion: 'v1', kind: 'ConfigMap', name: 'shop-settings',
  namespace: 'shop', context: defaults.context, resource: 'configmaps', demo: false, patch: { data: { value: 'new' } },
};
function App({ initialKey = KEY, visible = true, ...props }: Partial<ComponentProps<typeof AIChat>> & { initialKey?: string; visible?: boolean }) {
  const [session, setSession] = useState<AISession | null>(initialKey
    ? { provider: 'openai', model: catalog[0].model, baseUrl: catalog[0].baseUrl, apiKey: initialKey, enabled: true } : null);
  const history = useCopilotHistory(session);
  return visible ? <AIChat {...defaults} {...{ session, setSession, history }} {...props}/> : null;
}
const provider = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Provider' });
const model = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Model ID' });
const tab = (name: 'Configuration' | 'Chat') => screen.getByRole<HTMLButtonElement>('tab', { name, exact: true });
const openSettings = () => fireEvent.click(tab('Configuration'));
const openChat = () => fireEvent.click(tab('Chat'));
async function mount(ui: React.ReactElement) {
  const view = render(ui);
  await waitFor(() => expect(screen.queryByText('Loading providers from Atlas…')).toBeNull());
  return view;
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const question = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Your question' });
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const change = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const ask = (text: string) => { change(question(), text); fireEvent.click(button('Send')); };
const log = () => screen.getByRole('log', { name: 'Chat transcript' });
const focus = () => screen.getByRole<HTMLSelectElement>('combobox', { name: /Resource focus/ });
const conversation = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Conversation' });
const enableButton = () => button('Enable Cluster Copilot');
const enable = () => { change(screen.getByLabelText('OpenAI API key'), KEY); fireEvent.click(enableButton()); };
function mockFetch() {
  const chat = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => json({ reply: 'Noted.' }));
  const action = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => json({ message: 'Kubernetes accepted the change.', demo: false }));
  const getCatalog = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => json({ providers: catalog }));
  const fetch = vi.fn((url: string, init: RequestInit) => {
    if (url === '/api/ai/providers') return getCatalog(url, init);
    if (url === '/api/ai/action') return action(url, init);
    if (url.startsWith('/api/ai/chat?')) return chat(url, init);
    throw new Error('Unexpected request');
  });
  vi.stubGlobal('fetch', fetch);
  return Object.assign(chat, { action, getCatalog, allRequests: fetch });
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function mockSpeech(prefixed = false) {
  const instance = () => ({
    start: vi.fn(), stop: vi.fn(), abort: vi.fn(), continuous: true, interimResults: true,
    onend: null as (() => void) | null,
    onerror: null as ((e: { error: string }) => void) | null,
    onresult: null as ((e: { resultIndex: number; results: Array<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null,
  });
  const sessions: ReturnType<typeof instance>[] = [];
  vi.stubGlobal(prefixed ? 'webkitSpeechRecognition' : 'SpeechRecognition', class {
    constructor() { const r = instance(); sessions.push(r); return r; }
  });
  return sessions;
}
const result = (transcript: string, isFinal = true) => ({ resultIndex: 0, results: [{ isFinal, 0: { transcript } }] });

it('keeps the conversation, resource, draft, and keyboard focus when visiting Configuration; stops the mic', async () => {
  const chat = mockFetch(), sessions = mockSpeech();
  await mount(<App/>);
  change(focus(), pod.id);
  ask('First turn');
  await within(log()).findByText('Noted.');
  change(question(), 'Unsent draft');
  fireEvent.click(button('Voice typing'));
  const [r] = sessions, late = r.onresult!;
  question().focus();
  question().setSelectionRange(2, 5);
  openSettings();
  expect(screen.getByRole('tabpanel', { name: 'Configuration' })).toBeTruthy();
  expect(screen.queryByRole('log')).toBeNull();
  expect(screen.queryByRole('textbox', { name: 'Your question' })).toBeNull();
  expect(r.abort).toHaveBeenCalledOnce();
  act(() => late(result('late dictation')));
  openChat();
  expect(screen.queryByRole('combobox', { name: 'Provider' })).toBeNull();
  expect(focus().value).toBe(pod.id);
  expect(question().value).toBe('Unsent draft');
  expect(document.activeElement).toBe(question());
  expect([question().selectionStart, question().selectionEnd]).toEqual([2, 5]);
  expect(within(log()).getByText('Noted.')).toBeTruthy();
  expect(button('Voice typing').getAttribute('aria-pressed')).toBe('false');
  expect(chat).toHaveBeenCalledTimes(1);
});

it('uses arrow keys, Home and End to switch panels without moving focus out of the tablist', async () => {
  mockFetch();
  await mount(<App/>);
  tab('Chat').focus();
  for (const [from, key, to] of [
    ['Chat', 'ArrowRight', 'Configuration'], ['Configuration', 'Home', 'Chat'],
    ['Chat', 'End', 'Configuration'], ['Configuration', 'ArrowLeft', 'Chat'],
  ] as const) {
    fireEvent.keyDown(tab(from), { key });
    expect(document.activeElement).toBe(tab(to));
    expect(tab(to).tabIndex).toBe(0);
    expect(tab(from).tabIndex).toBe(-1);
    expect(screen.getByRole('tabpanel', { name: to }).id).toBe(tab(to).getAttribute('aria-controls'));
  }
});

it('does not cancel or duplicate a pending send on panel switches; Cancel remains available on return', async () => {
  const chat = mockFetch();
  let finish!: (value: Response) => void;
  chat.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount(<App/>);
  ask('Still working?');
  openSettings();
  expect(chat.mock.calls[0][1].signal?.aborted).toBe(false);
  openChat();
  expect(question().disabled).toBe(true);
  fireEvent.click(button('Cancel'));
  await act(async () => finish(json({ reply: 'stale reply' })));
  expect(chat.mock.calls[0][1].signal?.aborted).toBe(true);
  expect(question().value).toBe('Still working?');
  expect(within(log()).queryByText('stale reply')).toBeNull();
  expect(chat).toHaveBeenCalledTimes(1);
});

it('can switch between concurrent requests, cancel the original, and ignore its late reply', async () => {
  const chat = mockFetch();
  let first!: (value: Response) => void, second!: (value: Response) => void;
  chat.mockImplementationOnce(() => new Promise(resolve => { first = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { second = resolve; }));
  await mount(<App/>);
  ask('First request');
  fireEvent.click(button('New chat'));
  ask('Second request');
  change(conversation(), '1');
  expect(question().disabled).toBe(true);
  expect(within(log()).queryByText('Second request')).toBeNull();
  fireEvent.click(button('Cancel'));
  await act(async () => first(json({ reply: 'stale reply' })));
  expect(question().value).toBe('First request');
  expect(question().disabled).toBe(false);
  expect(within(log()).queryByText('stale reply')).toBeNull();
  change(conversation(), '2');
  expect(question().disabled).toBe(true);
  expect(chat.mock.calls[1][1].signal?.aborted).toBe(false);
  await act(async () => second(json({ reply: 'current reply' })));
  expect(within(log()).getByText('current reply')).toBeTruthy();
  expect(question().value).toBe('');
  expect(chat).toHaveBeenCalledTimes(2);
});

it.each([false, true])('restores transcript reading position after a reply finishes in Configuration (at bottom: %s)', async following => {
  const chat = mockFetch();
  await mount(<App/>);
  ask('First turn');
  await within(log()).findByText('Noted.');
  const viewport = log();
  expect(viewport.tabIndex).toBe(0);
  // jsdom has no layout engine. Model the browser's clamped scroll position.
  let height = 1000, top = 0;
  Object.defineProperties(viewport, {
    clientHeight: { get: () => 200 }, scrollHeight: { get: () => height },
    scrollTop: { get: () => top, set: (y: number) => { top = Math.min(height - 200, y); } },
  });
  viewport.scrollTop = following ? 800 : 260;
  fireEvent.scroll(viewport);
  let finish!: (value: Response) => void;
  chat.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  ask('Next turn');
  openSettings();
  height = 1600;
  await act(async () => finish(json({ reply: 'Finished in the background.' })));
  expect(chat.mock.calls[1][1].signal?.aborted).toBe(false);
  openChat();
  expect(within(log()).getByText('Finished in the background.')).toBeTruthy();
  expect(viewport.scrollTop).toBe(following ? 1400 : 260);
  expect(chat).toHaveBeenCalledTimes(2);
});

it('keeps following on resize even if the previous automatic scroll event arrives late', async () => {
  let resize!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe() {} disconnect() {}
  });
  mockFetch();
  await mount(<App/>);
  const viewport = log();
  let height = 200, top = 0;
  Object.defineProperties(viewport, {
    clientHeight: { get: () => height }, scrollHeight: { get: () => 1000 },
    scrollTop: { get: () => top, set: (y: number) => { top = Math.min(1000 - height, y); } },
  });
  ask('Long reply');
  await within(log()).findByText('Noted.');
  expect(top).toBe(800);
  height = 160;
  fireEvent.scroll(viewport); // Previous follow, not the user scrolling up.
  resize();
  expect(top).toBe(840);
  viewport.scrollTop = 300;
  fireEvent.scroll(viewport);
  height = 120;
  resize();
  expect(top).toBe(300);
});

it('sends on plain Enter only, respecting composition, key repeats, validation, and pending work', async () => {
  const chat = mockFetch();
  chat.mockImplementationOnce(() => new Promise(() => {}));
  await mount(<App/>);
  const enter = (opts = {}) => fireEvent.keyDown(question(), { key: 'Enter', ...opts });
  change(question(), 'first');
  expect(enter({ shiftKey: true })).toBe(true); // The browser may insert a newline.
  change(question(), 'first\nsecond');
  fireEvent.compositionStart(question());
  expect(enter()).toBe(true);
  fireEvent.compositionEnd(question());
  expect(enter({ isComposing: true })).toBe(true);
  expect(enter({ keyCode: 229 })).toBe(true);
  enter({ repeat: true });
  for (const invalid of ['  ', 'a'.repeat(4001), KEY]) {
    change(question(), invalid);
    enter();
  }
  expect(chat).not.toHaveBeenCalled();
  change(question(), 'first\nsecond');
  expect(enter()).toBe(false);
  await waitFor(()=>expect(question().disabled).toBe(true));
  enter();
  expect(chat).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(chat.mock.calls[0][1].body)).messages[0].content).toBe('first\nsecond');
});

it.each([false, true])('starts voice only by explicit action and appends final speech to the latest editable draft (prefixed: %s)', async prefixed => {
  const chat = mockFetch(), sessions = mockSpeech(prefixed);
  await mount(<App/>);
  const mic = () => button('Voice typing');
  change(question(), 'Typed');
  expect(mic().disabled).toBe(false);
  expect(sessions).toHaveLength(0);
  expect(screen.getByText(/browser may send audio to its speech service/)).toBeTruthy();
  fireEvent.click(mic());
  const [r] = sessions;
  expect(r.start).toHaveBeenCalledTimes(1);
  expect(r.continuous).toBe(true);
  expect(r.interimResults).toBe(false);
  act(() => r.onresult!(result('interim', false)));
  expect(question().value).toBe('Typed');
  change(question(), 'Edited while speaking:');
  fireEvent.click(button('Stop voice typing'));
  expect(r.stop).toHaveBeenCalledTimes(1);
  act(() => {
    r.onresult!(result('a question'));
    r.onresult!(result('a question')); // A repeated final does not duplicate text.
    r.onend!();
  });
  expect(question().value).toBe('Edited while speaking: a question');
  expect(mic().disabled).toBe(false);
  expect(chat).not.toHaveBeenCalled();
  expect(sessions).toHaveLength(1);
  change(question(), 'Corrected');
  expect(question().value).toBe('Corrected');
});

it('stops dictation before sending, suppresses late results and disables the mic while pending', async () => {
  const chat = mockFetch(), sessions = mockSpeech();
  chat.mockImplementationOnce(() => new Promise(() => {}));
  await mount(<App/>);
  change(question(), 'Only this');
  fireEvent.click(button('Voice typing'));
  const [r] = sessions, late = r.onresult!;
  fireEvent.keyDown(question(), { key: 'Enter' });
  expect(r.abort).toHaveBeenCalledTimes(1);
  expect(button('Voice typing').disabled).toBe(true);
  act(() => late(result('discard this')));
  fireEvent.click(button('Cancel'));
  expect(question().value).toBe('Only this');
  expect(sessions).toHaveLength(1);
  expect(chat).toHaveBeenCalledTimes(1);
});

it.each(['namespace', 'context', 'resource', 'model', 'provider', 'new chat', 'switch chat', 'disable', 'unmount'])('aborts voice typing on %s and ignores stale callbacks', async scope => {
  const chat = mockFetch(), sessions = mockSpeech();
  const view = await mount(<App/>);
  if (scope === 'switch chat') fireEvent.click(button('New chat'));
  fireEvent.click(button('Voice typing'));
  const [r] = sessions, late = r.onresult!;
  if (scope === 'namespace') view.rerender(<App namespace="other"/>);
  if (scope === 'context') view.rerender(<App context="other"/>);
  if (scope === 'resource') change(focus(), pod.id);
  if (scope === 'new chat') fireEvent.click(button('New chat'));
  if (scope === 'switch chat') change(conversation(), '1');
  if (['model', 'provider', 'disable'].includes(scope)) openSettings();
  if (scope === 'model') change(model(), 'other');
  if (scope === 'provider') change(provider(), 'ollama-local');
  if (scope === 'disable') fireEvent.click(button('Disable & forget key'));
  if (scope === 'unmount') view.unmount();
  expect(r.abort).toHaveBeenCalledTimes(1);
  act(() => late(result('discard this')));
  const draft = screen.queryByLabelText<HTMLTextAreaElement>('Your question');
  expect(draft?.value || '').toBe('');
  expect(sessions).toHaveLength(1);
  expect(chat).not.toHaveBeenCalled();
});

it.each([
  ['not-allowed', /permission was denied/], ['audio-capture', /No microphone/],
  ['network', /could not be reached/], ['other', /unavailable right now/],
] as const)('handles %s recognition failures without changing or sending the draft', async (error, message) => {
  const chat = mockFetch(), sessions = mockSpeech();
  await mount(<App/>);
  change(question(), 'still here');
  fireEvent.click(button('Voice typing'));
  const [r] = sessions, lateEnd = r.onend!;
  act(() => { r.onerror!({ error }); lateEnd(); });
  expect(screen.getByText(message).getAttribute('role')).toBe('status');
  expect(button('Voice typing').disabled).toBe(false);
  expect(question().value).toBe('still here');
  expect(chat).not.toHaveBeenCalled();
});

it('keeps typing available if speech is unsupported or the browser refuses to start', async () => {
  const chat = mockFetch();
  const view = await mount(<App/>);
  expect(button('Voice typing').disabled).toBe(true);
  expect(screen.getByText(/doesn’t support voice typing/)).toBeTruthy();
  vi.stubGlobal('SpeechRecognition', class { start() { throw new DOMException('Denied', 'NotAllowedError'); } abort() {} });
  view.rerender(<App/>);
  fireEvent.click(button('Voice typing'));
  expect(screen.getByText(/permission was denied/)).toBeTruthy();
  expect(question().disabled).toBe(false);
  expect(chat).not.toHaveBeenCalled();
});

it('explains disclosure and paid demo before opt-in; enabling and choosing a suggestion send nothing', async () => {
  const fetch = mockFetch();
  const stored = vi.spyOn(Storage.prototype, 'setItem');
  await mount(<App initialKey="" context={DEMO}/>);
  const input = screen.getByLabelText<HTMLInputElement>('OpenAI API key');
  expect(input.type).toBe('password');
  expect(input.autocomplete).toBe('off');
  expect(screen.getByText('OpenAI is an external, paid service.')).toBeTruthy();
  const disclosure = screen.getByText(/When you send a message/).textContent!;
  for (const word of ['chat', 'namespace', 'bounded', 'names', 'kinds', 'statuses', 'relationships', 'diagnostic metadata', 'logs', 'full manifests', 'Secret values', 'kubeconfig']) expect(disclosure).toContain(word);
  expect(screen.getByText(/Demo uses sample resources, but model-assisted answers still make a real, billable/)).toBeTruthy();
  expect(screen.getByText(/clicking the action button is the write step/)).toBeTruthy();
  expect(tab('Configuration').getAttribute('aria-selected')).toBe('true');
  expect(tab('Chat').disabled).toBe(true);
  for (const bad of ['', 'not-a-key', 'sk-', 'sk-bad key']) {
    change(input, bad);
    expect(enableButton().disabled).toBe(true);
  }
  enable();
  expect(tab('Chat').getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('tabpanel', { name: 'Chat' })).toBeTruthy();
  expect(document.activeElement).toBe(tab('Chat'));
  expect(screen.queryByLabelText('OpenAI API key')).toBeNull();
  for (const name of ['Diagnosis', 'Inventory', 'Manifest']) {
    fireEvent.click(button(name));
    expect(question().value).not.toBe('');
  }
  expect(document.body.innerHTML).not.toContain(KEY);
  expect(stored).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(fetch.allRequests).toHaveBeenCalledTimes(1);
  expect(fetch.getCatalog).toHaveBeenCalledWith('/api/ai/providers', expect.objectContaining({
    method: 'GET', mode: 'same-origin', cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' },
  }));
});

it('posts only scoped identity and complete turns, with the key only in the same-origin authorization header', async () => {
  const fetch = mockFetch();
  await mount(<App resources={[pod, { ...pod, namespace: 'private', id: 'hidden', name: 'database' }, { ...pod, namespace: '', id: 'cluster', name: 'node' }]}/>);
  expect(within(focus()).getAllByRole('option')).toHaveLength(2);
  change(focus(), pod.id);
  expect(fetch).not.toHaveBeenCalled();
  ask('What needs attention?');
  await within(log()).findByText('Noted.');
  const [url, init] = fetch.mock.calls[0];
  const messages = [{ role: 'user', content: 'What needs attention?' }];
  expect(url).toBe('/api/ai/chat?context=local%2Fteam+%26+dev&namespace=shop');
  expect(init).toMatchObject({ method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { Authorization: `Bearer ${KEY}`, 'X-Atlas-Action': 'ai', 'Content-Type': 'application/json' } });
  expect(JSON.parse(String(init.body))).toEqual({ provider: 'openai', model: catalog[0].model, expectedBaseUrl: catalog[0].baseUrl, resourceId: pod.id, messages });
  ask('Why?');
  await within(log()).findByText('Why?');
  expect(JSON.parse(String(fetch.mock.calls[1][1].body)).messages).toEqual([
    ...messages, { role: 'assistant', content: 'Noted.' }, { role: 'user', content: 'Why?' },
  ]);
});

it('sends only the most recent nine messages, starting and ending with the user', async () => {
  const fetch = mockFetch();
  let turn = 0;
  fetch.mockImplementation(async () => json({ reply: `reply ${++turn}` }));
  await mount(<App namespace=""/>);
  for (let i = 1; i <= 7; i++) {
    ask(`turn ${i}`);
    await screen.findByText(`reply ${i}`);
    const body = JSON.parse(String(fetch.mock.calls[i - 1][1].body));
    expect(body.resourceId).toBe('');
    expect(body.messages.length).toBe(Math.min(9, i * 2 - 1));
    expect(body.messages[0]).toEqual({ role: 'user', content: `turn ${Math.max(1, i - 4)}` });
    expect(body.messages.at(-1)).toEqual({ role: 'user', content: `turn ${i}` });
  }
});

it('counts Unicode code points in both limits and keeps malformed or oversize replies out of history', async () => {
  const fetch = mockFetch();
  const prompt = '🪐'.repeat(4000), reply = '🌙'.repeat(16000);
  fetch.mockResolvedValueOnce(json({ reply })).mockResolvedValueOnce(json({ reply: `${reply}X` })).mockResolvedValueOnce(new Response('not json'));
  await mount(<App/>);
  change(question(), `${prompt}X`);
  expect(button('Send').disabled).toBe(true);
  expect(screen.getByRole('alert').textContent).toContain('Shorten');
  ask(prompt);
  await within(log()).findByText(reply);
  expect(JSON.parse(String(fetch.mock.calls[0][1].body)).messages[0].content).toBe(prompt);
  ask('follow up');
  expect((await screen.findByRole('alert')).textContent).toContain('oversized');
  expect(question().value).toBe('follow up');
  fireEvent.click(button('Send'));
  await screen.findByRole('alert');
  expect(fetch.mock.calls[2][1].body).toBe(fetch.mock.calls[1][1].body);
  expect(within(log()).queryByText('follow up')).toBeNull();
  expect(JSON.parse(String(fetch.mock.calls[2][1].body)).messages[1].content).toBe(reply);
});

it('supports explicit retry, redacts the key from server text, and blocks putting it into chat', async () => {
  const fetch = mockFetch();
  fetch.mockResolvedValueOnce(json({ error: `Invalid key: ${KEY}` }, 401))
    .mockRejectedValueOnce(Error(`Network failure with ${KEY}`))
    .mockResolvedValueOnce(json({ reply: `Never share ${KEY}` }));
  await mount(<App/>);
  change(question(), `test ${KEY}`);
  expect(button('Send').disabled).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  ask('test request');
  expect((await screen.findByRole('alert')).textContent).toContain('Invalid key:');
  expect(document.body.textContent).not.toContain(KEY);
  expect(question().value).toBe('test request');
  fireEvent.click(button('Send'));
  expect((await screen.findByRole('alert')).textContent).toContain('Could not reach');
  fireEvent.click(button('Send'));
  await within(log()).findByText(/Never share/);
  ask('next');
  await within(log()).findByText('Noted.');
  expect(document.body.textContent).not.toContain(KEY);
  for (const [, init] of fetch.mock.calls) expect(String(init.body)).not.toContain(KEY);
  expect(fetch.mock.calls.slice(0, 3).map(([, init]) => JSON.parse(String(init.body)).messages.length)).toEqual([1, 1, 1]);
});

it('cancels a request and ignores its late success even while the next request is pending', async () => {
  const fetch = mockFetch();
  let finish!: (value: Response) => void, finishNext!: (value: Response) => void;
  fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishNext = resolve; }));
  await mount(<App/>);
  ask('first');
  fireEvent.click(button('Cancel'));
  expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
  expect(question().value).toBe('first');
  ask('second');
  await act(async () => finish(json({ reply: 'late' })));
  expect(screen.queryByText('late')).toBeNull();
  expect(button('Cancel')).toBeTruthy();
  await act(async () => finishNext(json({ reply: 'current' })));
  expect(within(log()).getByText('current')).toBeTruthy();
  expect(JSON.parse(String(fetch.mock.calls[1][1].body)).messages).toEqual([{ role: 'user', content: 'second' }]);
});

it('archives removed-resource history and unsent drafts, canceling pending inference only after confirmed disappearance', async () => {
  const fetch = mockFetch();
  const view = await mount(<App/>);
  ask('whole namespace');
  await within(log()).findByText('Noted.');
  change(focus(), pod.id);
  expect(log().querySelector('article')).toBeNull();
  ask('specific pod');
  await within(log()).findByText('Noted.');
  expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toMatchObject({ resourceId: pod.id, messages: [{ role: 'user', content: 'specific pod' }] });
  let finish!: (response: Response) => void;
  fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  ask('still there?');
  view.rerender(<App resources={[]} resourcesComplete={false}/>);
  expect(fetch.mock.calls[2][1].signal?.aborted).toBe(false);
  expect(focus().value).toBe(pod.id);
  expect(screen.queryByRole('log')).toBeNull();
  view.rerender(<App/>);
  expect(within(log()).getByText('specific pod')).toBeTruthy();
  view.rerender(<App resources={[]}/>);
  expect(fetch.mock.calls[2][1].signal?.aborted).toBe(true);
  expect(focus().value).toBe('');
  expect(screen.getByText('Read-only archive · Pod / cart · shop')).toBeTruthy();
  expect(within(log()).getByText('specific pod')).toBeTruthy();
  expect(within(log()).getByText('Unsent draft')).toBeTruthy();
  expect(within(log()).getByText('still there?')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  await act(async () => finish(json({ reply: 'stale after removal' })));
  expect(within(log()).queryByText('stale after removal')).toBeNull();
  change(conversation(), '1');
  expect(within(log()).getByText('whole namespace')).toBeTruthy();
  expect(within(log()).queryByText('specific pod')).toBeNull();
  expect(question().value).toBe('');
  view.rerender(<App/>);
  expect(focus().value).toBe('');
  change(focus(), pod.id);
  expect(log().querySelector('article')).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it.each(['snapshot first', 'receipt first'])('keeps the focused delete receipt on its archived turn (%s)', async order => {
  const fetch = mockFetch();
  const deletion = { ...plan, id: 'delete-cart', kind: pod.kind, name: pod.name, resource: 'pods', operation: 'delete', patch: undefined };
  fetch.mockResolvedValueOnce(json({ reply: 'Review the Pod deletion.', action: deletion }));
  let finish!: (response: Response) => void;
  fetch.action.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = await mount(<App/>);
  change(focus(), pod.id);
  change(question(), 'Another focused draft');
  fireEvent.click(button('New chat'));
  ask('Remove cart');
  await within(log()).findByText('Review the Pod deletion.');
  fireEvent.click(within(log()).getByRole('button',{name:'Run with agent'}));
  expect(fetch.action).toHaveBeenCalledOnce();
  const receipt = 'Kubernetes accepted the delete request for Pod/cart.';
  if (order === 'receipt first') await act(async () => finish(json({ message: receipt, demo: false })));
  view.rerender(<App resources={[]}/>);
  expect(screen.getByText('Read-only archive · Pod / cart · shop')).toBeTruthy();
  expect(within(log()).getByText('delete Pod/cart')).toBeTruthy();
  expect(within(log()).queryByRole('button')).toBeNull();
  if (order === 'snapshot first') {
    expect(within(log()).queryByText(/Not run/)).toBeNull();
    await act(async () => finish(json({ message: receipt, demo: false })));
  }
  expect(within(log()).getByText(receipt)).toBeTruthy();
  const archive = conversation().value;
  expect(conversation().options).toHaveLength(3); // One live chat and both focused archives.
  change(conversation(), '2');
  expect(within(log()).getByText('Another focused draft')).toBeTruthy();
  change(conversation(), archive);
  fireEvent.click(button('New chat'));
  expect(question().value).toBe('');
  expect(within(log()).queryByText(receipt)).toBeNull();
  ask('Read the inventory');
  await within(log()).findByText('Noted.');
  expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toMatchObject({
    resourceId: '', messages: [{ role: 'user', content: 'Read the inventory' }],
  });
  view.rerender(<App/>);
  change(focus(), pod.id);
  expect(conversation().options).toHaveLength(1);
  expect(log().querySelector('article')).toBeNull();
  change(focus(), '');
  change(conversation(), archive);
  expect(within(log()).getByText(receipt)).toBeTruthy();
  openSettings();
  fireEvent.click(button('Disable & forget key'));
  enable();
  expect(conversation().options).toHaveLength(1);
  expect(within(log()).queryByText(receipt)).toBeNull();
  expect(fetch.action).toHaveBeenCalledOnce();
});

it('archives an unexecuted plan when a different UID replaces the focused resource in one snapshot', async () => {
  const fetch = mockFetch();
  fetch.mockResolvedValueOnce(json({ reply: 'Review this proposed patch.', action: plan }));
  const resource = (uid: string) => ({ ...pod, manifest: { metadata: { uid } } });
  const view = await mount(<App resources={[resource('original')]}/>);
  change(focus(), pod.id);
  ask('Patch settings');
  await within(log()).findByText('Review this proposed patch.');
  view.rerender(<App resources={[resource('replacement')]}/>);
  expect(focus().value).toBe('');
  expect(within(log()).getByText(/Archived proposals cannot be executed/)).toBeTruthy();
  expect(within(log()).getByText('Reviewed payload')).toBeTruthy();
  expect(log().querySelector('button')).toBeNull();
  change(focus(), pod.id);
  expect(log().querySelector('article')).toBeNull();
  expect(conversation().options).toHaveLength(1);
  expect(fetch.action).not.toHaveBeenCalled();
});

it.each(['context', 'namespace'])('isolates hidden pending work and restores it only in its original %s', async scope => {
  const chat = mockFetch();
  const view = await mount(<App/>);
  change(focus(), pod.id);
  ask('Old scope');
  await within(log()).findByText('Noted.');
  let finish!: (value: Response) => void;
  chat.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  ask('Pending');
  openSettings();
  view.rerender(<App {...{ [scope]: 'new-scope' }}/>);
  expect(chat.mock.calls[1][1].signal?.aborted).toBe(false);
  await act(async () => finish(json({ reply: 'original scope reply' })));
  openChat();
  expect(focus().value).toBe('');
  expect(question().value).toBe('');
  expect(log().querySelector('article')).toBeNull();
  view.rerender(<App/>);
  expect(focus().value).toBe(pod.id);
  expect(within(log()).getByText('original scope reply')).toBeTruthy();
});

it('aborts on forget or unmount and never restores the transcript on re-enable', async () => {
  const fetch = mockFetch();
  const view = await mount(<App/>);
  ask('old history');
  await within(log()).findByText('Noted.');
  let finish!: (value: Response) => void;
  fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  ask('pending');
  openSettings();
  fireEvent.click(button('Disable & forget key'));
  expect(fetch.mock.calls[1][1].signal?.aborted).toBe(true);
  expect(screen.getByLabelText<HTMLInputElement>('OpenAI API key').value).toBe('');
  enable();
  await act(async () => finish(json({ reply: 'discarded' })));
  expect(log().querySelector('article')).toBeNull();
  expect(question().value).toBe('');
  fetch.mockImplementationOnce(() => new Promise(() => {}));
  ask('new');
  view.unmount();
  expect(fetch.mock.calls[2][1].signal?.aborted).toBe(true);
  expect(JSON.parse(String(fetch.mock.calls[2][1].body)).messages).toEqual([{ role: 'user', content: 'new' }]);
});

it('renders inert text and sends single or multiple complete manifest fences only to Deploy review', async () => {
  const fetch = mockFetch(), review = vi.fn();
  const a = 'apiVersion: v1\nkind: Pod\nmetadata: {name: one}';
  const b = 'apiVersion: v1\nkind: Service\nmetadata: {name: two}';
  const batch = `---\n${a}\n---\n${b}\n---`;
  const reply = ['<img src=x onerror=alert(1)>', '```yaml', batch, '```', '~~~YML', a, '~~~',
    '```sh', 'kubectl apply -f draft.yaml', '```', '```yaml', 'color: red', '```', '```yaml', a].join('\n');
  fetch.mockResolvedValueOnce(json({ reply }));
  await mount(<App onReviewYAML={review}/>);
  ask('draft manifests');
  await within(log()).findByText('<img src=x onerror=alert(1)>');
  expect(log().querySelector('img')).toBeNull();
  const buttons = within(log()).getAllByRole('button', { name: 'Review in Deploy' });
  expect(buttons).toHaveLength(2);
  expect(review).not.toHaveBeenCalled();
  fireEvent.click(buttons[0]);
  fireEvent.click(buttons[1]);
  fireEvent.click(button('Review all 2 YAML blocks in Deploy'));
  expect(review.mock.calls).toEqual([[`${batch}\n`], [`${a}\n`], [`${batch}\n---\n${a}\n`]]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([{ context: 'other-cluster' }, { namespace: 'private' }, { demo: true }, { operation: 'unknown' }, { patch: null }])(
  'never renders an executable action for a mismatching plan (%o)', async mismatch => {
    const fetch = mockFetch();
    fetch.mockResolvedValueOnce(json({ reply: 'Suggested change', action: { ...plan, ...mismatch } }));
    await mount(<App/>);
    ask('Suggest a change');
    await within(log()).findByText('Suggested change');
    expect(within(log()).queryByRole('button')).toBeNull();
    expect(fetch.action).not.toHaveBeenCalled();
  });

it('keeps action errors inline with the answer and omits them from the next provider request', async () => {
  const fetch = mockFetch();
  fetch.mockResolvedValueOnce(json({ reply: 'Check the metadata.', actionError: `Proposal rejected: ${KEY}` }));
  await mount(<App/>);
  ask('Review config');
  await within(log()).findByText('Proposal rejected: •••');
  expect(within(log()).getByText('Check the metadata.')).toBeTruthy();
  expect(within(log()).queryByRole('button')).toBeNull();
  ask('What next?');
  await within(log()).findByText('Noted.');
  expect(JSON.parse(String(fetch.mock.calls[1][1].body)).messages).toEqual([
    { role: 'user', content: 'Review config' }, { role: 'assistant', content: 'Check the metadata.' }, { role: 'user', content: 'What next?' },
  ]);
});

it('records action completion on the originating turn after leaving, without rearming it or sending plan metadata to the provider', async () => {
  const fetch = mockFetch();
  fetch.mockResolvedValueOnce(json({ reply: 'Review this proposed patch.', action: plan }));
  let finish!: (response: Response) => void;
  fetch.action.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = await mount(<App namespace=""/>); // All namespaces permits an explicitly named target.
  ask('Patch settings');
  await within(log()).findByText('Review this proposed patch.');
  expect(fetch.action).not.toHaveBeenCalled();
  fireEvent.click(within(log()).getByRole('button',{name:'Run with agent'}));
  expect(fetch.action).toHaveBeenCalledOnce();
  fireEvent.click(button('New chat'));
  change(conversation(), '1');
  expect(within(log()).getByRole<HTMLButtonElement>('button',{name:'Working…'}).disabled).toBe(true);
  change(conversation(), '2');
  view.rerender(<App visible={false} namespace=""/>);
  await act(async () => finish(json({ message: 'Kubernetes accepted the change.', demo: false })));
  view.rerender(<App namespace=""/>);
  await screen.findByLabelText('Your question');
  expect(within(log()).queryByText(/Kubernetes accepted the change/)).toBeNull();
  change(conversation(), '1');
  expect(within(log()).getByText(/Kubernetes accepted the change/)).toBeTruthy();
  expect(within(log()).getByRole<HTMLButtonElement>('button',{name:'Finished'}).disabled).toBe(true);
  ask('What now?');
  await within(log()).findByText('Noted.');
  expect(JSON.parse(String(fetch.mock.calls[1][1].body)).messages).toEqual([
    { role: 'user', content: 'Patch settings' }, { role: 'assistant', content: 'Review this proposed patch.' }, { role: 'user', content: 'What now?' },
  ]);
  expect(fetch.action).toHaveBeenCalledOnce();
});

it.each(catalog.filter(p => p.requiresKey))('discloses $name and sends the selected model to the shown destination only on Send', async p => {
  const fetch = mockFetch(), key = `${p.id === 'openai' ? 'sk-' : ''}test./=+!~:@$`;
  await mount(<App initialKey=""/>);
  expect(Array.from(provider().options, o => o.textContent)).toEqual(catalog.map(p => p.name));
  change(provider(), p.id);
  expect(screen.getByText(p.baseUrl)).toBeTruthy();
  expect(model().value).toBe(p.model);
  expect(screen.getByText(/When you send a message/).textContent).toContain(p.name);
  if (['openrouter', 'litellm'].includes(p.id)) expect(screen.getByText(/gateway that can route requests to upstream providers/)).toBeTruthy();
  const input = screen.getByLabelText<HTMLInputElement>(`${p.name} API key`);
  expect(input.type).toBe('password');
  for (const bad of [' key', 'key ', 'key key', 'key\tkey', 'key🪐', 'x'.repeat(2049)]) {
    change(input, bad);
    expect(enableButton().disabled).toBe(true);
  }
  change(input, key);
  if (p.id === 'litellm') {
    expect(screen.getByText(/Enter a model alias configured on this LiteLLM proxy/)).toBeTruthy();
    expect(enableButton().disabled).toBe(true);
  }
  change(model(), 'team/model-v2:1');
  fireEvent.click(enableButton());
  expect(fetch.allRequests).toHaveBeenCalledTimes(1);
  fetch.mockResolvedValueOnce(json({ reply: '**Noted.**' }));
  ask('**First turn**');
  expect((await within(log()).findByText('Noted.')).tagName).toBe('STRONG');
  expect(within(log()).getByText('**First turn**').tagName).toBe('P');
  expect(within(log()).getByRole('heading', { name: p.name })).toBeTruthy();
  const [, init] = fetch.mock.calls[0];
  expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${key}`);
  expect(String(init.body)).not.toContain(key);
  expect(JSON.parse(String(init.body))).toEqual({ provider: p.id, model: 'team/model-v2:1', expectedBaseUrl: p.baseUrl,
    resourceId: '', messages: [{ role: 'user', content: '**First turn**' }] });
});

it('allows a 2048-character key and prevents one-character keys expanding redacted history', async () => {
  const fetch = mockFetch();
  await mount(<App initialKey=""/>);
  change(provider(), 'gemini');
  const input = screen.getByLabelText('Google Gemini API key');
  change(input, '~'.repeat(2048));
  expect(enableButton().disabled).toBe(false);
  change(input, '~');
  fireEvent.click(enableButton());
  fetch.mockResolvedValueOnce(json({ reply: '~'.repeat(16000) }));
  ask('First turn');
  await within(log()).findByText('•'.repeat(16000));
  ask('Next turn');
  await within(log()).findByText('Noted.');
  expect(JSON.parse(String(fetch.mock.calls[1][1].body)).messages[1].content).toBe('•'.repeat(16000));
});

it('local Ollama requires explicit opt-in, omits authorization, and never masks text with an empty key', async () => {
  const fetch = mockFetch();
  await mount(<App/>);
  openSettings();
  change(provider(), 'ollama-local');
  expect(screen.getByText(/local Ollama endpoint does not guarantee offline processing/)).toBeTruthy();
  expect(screen.getByText(/cloud-backed models can forward your data/)).toBeTruthy();
  expect(screen.getByText(/No API key is needed or sent/)).toBeTruthy();
  expect(screen.queryByLabelText(/API key$/)).toBeNull();
  expect(screen.queryByLabelText('Your question')).toBeNull();
  fireEvent.click(enableButton());
  expect(fetch.allRequests).toHaveBeenCalledTimes(1);
  fetch.mockResolvedValueOnce(json({ error: 'Model is unavailable' }, 502)).mockResolvedValueOnce(json({ reply: '**Use a local model.**' }));
  ask('Which model?');
  expect((await screen.findByRole('alert')).textContent).toContain('Model is unavailable');
  fireEvent.click(button('Send'));
  expect((await within(log()).findByText('Use a local model.')).tagName).toBe('STRONG');
  expect(document.body.textContent).not.toContain('•');
  for (const [, init] of fetch.mock.calls) {
    expect(new Headers(init.headers).has('authorization')).toBe(false);
    expect(JSON.parse(String(init.body))).toMatchObject({ provider: 'ollama-local', expectedBaseUrl: catalog[4].baseUrl, model: catalog[4].model });
  }
  openSettings();
  fireEvent.click(button('Disable Cluster Copilot'));
  expect(screen.queryByLabelText('Your question')).toBeNull();
});

it('forgets entered keys and old turns on provider switch, aborting even when a reply arrives late', async () => {
  const fetch = mockFetch();
  await mount(<App/>);
  ask('old history');
  await within(log()).findByText('Noted.');
  let finish!: (value: Response) => void;
  fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  ask('pending');
  openSettings();
  change(provider(), 'anthropic');
  expect(fetch.mock.calls[1][1].signal?.aborted).toBe(true);
  change(screen.getByLabelText('Anthropic API key'), 'unsent-key');
  change(provider(), 'openai');
  expect(screen.getByLabelText<HTMLInputElement>('OpenAI API key').value).toBe('');
  change(provider(), 'anthropic');
  const input = screen.getByLabelText<HTMLInputElement>('Anthropic API key');
  expect(input.value).toBe('');
  change(input, 'new-key');
  fireEvent.click(enableButton());
  await act(async () => finish(json({ reply: 'old late reply' })));
  expect(log().querySelector('article')).toBeNull();
  expect(question().value).toBe('');
  ask('new turn');
  await within(log()).findByText('Noted.');
  const [, init] = fetch.mock.calls[2];
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer new-key');
  expect(JSON.parse(String(init.body)).messages).toEqual([{ role: 'user', content: 'new turn' }]);
});

it('maintains session in tab memory across views only after revalidating the destination', async () => {
  const fetch = mockFetch();
  const view = await mount(<App/>);
  openSettings();
  change(model(), 'custom-model');
  openChat();
  ask('before leaving');
  await within(log()).findByText('Noted.');
  view.rerender(<App visible={false}/>);
  view.rerender(<App/>);
  expect(screen.queryByLabelText('Your question')).toBeNull();
  await screen.findByLabelText('Your question');
  expect(within(log()).getByText('before leaving')).toBeTruthy();
  openSettings();
  expect(model().value).toBe('custom-model');
  openChat();
  ask('returned');
  await waitFor(() => expect(within(log()).getAllByText('Noted.')).toHaveLength(2));
  expect(new Headers(fetch.mock.calls[1][1].headers).get('authorization')).toBe(`Bearer ${KEY}`);
  view.rerender(<App visible={false}/>);
  const updated = { ...catalog[0], baseUrl: 'https://changed.example/v1' };
  fetch.getCatalog.mockResolvedValueOnce(json({ providers: [updated] }));
  view.rerender(<App/>);
  expect(screen.queryByLabelText('Your question')).toBeNull();
  const key = await screen.findByLabelText<HTMLInputElement>('OpenAI API key');
  expect(key.value).toBe('');
  expect(model().value).toBe(updated.model);
  expect(screen.getByText(updated.baseUrl)).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(2);
  view.rerender(<App visible={false}/>);
  view.rerender(<App/>);
  await screen.findByLabelText('OpenAI API key'); // The former endpoint cannot resurrect its old credential.
  enable();
  expect(log().querySelector('article')).toBeNull();
});

it('isolates conversations and pending work by model within one destination', async () => {
  const fetch = mockFetch();
  await mount(<App/>);
  change(focus(), pod.id);
  let finish!: (value: Response) => void;
  fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  ask('pending old model');
  openSettings();
  change(model(), '');
  expect(fetch.mock.calls[0][1].signal?.aborted).toBe(false);
  expect(tab('Chat').disabled).toBe(true);
  expect(screen.queryByLabelText('Your question')).toBeNull();
  change(model(), 'edited-model');
  openChat();
  expect(focus().value).toBe(pod.id);
  expect(log().querySelector('article')).toBeNull();
  expect(question().value).toBe('');
  ask('new model question');
  await within(log()).findByText('Noted.');
  expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toMatchObject({ resourceId: pod.id, model: 'edited-model', messages: [{ role: 'user', content: 'new model question' }] });
  await act(async () => finish(json({ reply: 'old model response' })));
  expect(within(log()).queryByText('old model response')).toBeNull();
  openSettings();
  change(model(), catalog[0].model);
  openChat();
  expect(within(log()).getByText('old model response')).toBeTruthy();
  expect(within(log()).queryByText('Noted.')).toBeNull();
});

it.each([
  ['HTTP error', () => Promise.resolve(json({}, 503))],
  ['network error', () => Promise.reject(new Error('offline'))],
  ['malformed response', () => Promise.resolve(new Response('not json'))],
  ['empty catalog', () => Promise.resolve(json({ providers: [] }))],
  ['duplicate destinations', () => Promise.resolve(json({ providers: [catalog[0], catalog[0]] }))],
  ['unexpected key policy', () => Promise.resolve(json({ providers: [{ ...catalog[4], requiresKey: true }] }))],
] as const)('fails closed on %s and allows retry without restoring a credential', async (_, result) => {
  const fetch = mockFetch();
  fetch.getCatalog.mockImplementationOnce(result);
  render(<App/>);
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load');
  expect(screen.queryByLabelText('Your question')).toBeNull();
  fireEvent.click(button('Retry provider catalog'));
  expect((await screen.findByLabelText<HTMLInputElement>('OpenAI API key')).value).toBe('');
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps individual provider configuration errors visible without blocking other choices', async () => {
  const fetch = mockFetch();
  fetch.getCatalog.mockResolvedValueOnce(json({ providers: [{ ...catalog[0], baseUrl: '', error: 'Invalid configured endpoint.' }, catalog[4]] }));
  await mount(<App/>);
  expect(screen.getByRole('alert').textContent).toContain('Invalid configured endpoint.');
  expect(screen.queryByLabelText('OpenAI API key')).toBeNull();
  expect(screen.queryByLabelText('Your question')).toBeNull();
  change(provider(), 'ollama-local');
  fireEvent.click(enableButton());
  expect(question()).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});
