import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import { KeyRound, MessageSquare, Mic, Plus, ScanLine, Send, Settings2, Sparkles, Square, UserRound } from 'lucide-react';
import { DEMO, type Resource } from './model';
import { fetchProviders, newSession, reconcileSession, validKey, type AIProvider, type AISession } from './ai-providers';
import { ChatReply } from './ChatReply';
import { CopilotActionCard, type CopilotActionPlan, type CopilotActionStatus } from './CopilotActionCard';
import type { ChatThread, CopilotHistory } from './copilot-history';
import { useVoiceDraft } from './use-voice-draft';
import './ai-chat.css';

type Props = {
  context: string; namespace: string; resources: Resource[]; resourcesComplete?: boolean; history: CopilotHistory;
  session: AISession | null; setSession: Dispatch<SetStateAction<AISession | null>>; onReviewYAML: (yaml: string) => void;
};
const USER_LIMIT = 4000, REPLY_LIMIT = 16000;
const lengthOf = (s: string) => Array.from(s).length;
const suggestions = [
  ['Diagnosis', 'Which resources need attention? Explain the evidence and suggest what to check next.'],
  ['Inventory', 'Summarize the resources in this scope and how they relate to each other.'],
  ['Manifest', 'Draft a Deployment and a matching Service for this namespace. Return YAML for review.'],
] as const;

function KeySetup({ provider, modelReady, onEnable }: { provider: AIProvider; modelReady: boolean; onEnable: (key: string) => void }) {
  const field = useRef<HTMLInputElement>(null);
  const [ready, setReady] = useState(false);
  return <form className="ai-setup" onSubmit={event => {
    event.preventDefault();
    const key = field.current?.value || '';
    if (modelReady && validKey(provider, key)) {
      if (field.current) field.current.value = '';
      setReady(false);
      onEnable(key);
    }
  }}>
    {provider.requiresKey && <label htmlFor="atlas-ai-key"><KeyRound aria-hidden="true"/>{provider.name} API key</label>}
    <div className="ai-controls">
      {provider.requiresKey && <input id="atlas-ai-key" ref={field} type="password" maxLength={2048} autoComplete="off" autoCapitalize="off" spellCheck={false}
        placeholder={provider.id === 'openai' ? 'sk-…' : 'API key'} aria-describedby="atlas-ai-key-help"
        onChange={e => setReady(validKey(provider, e.currentTarget.value))}/>}
      <button type="submit" className="ai-primary" disabled={!modelReady || (provider.requiresKey && !ready)}>Enable Cluster Copilot</button>
    </div>
    <small id="atlas-ai-key-help">{provider.requiresKey
      ? `${provider.id === 'openai' ? 'Use an sk- key. ' : ''}Keys may contain up to 2048 printable ASCII characters without spaces. Atlas keeps your key in tab memory only.`
      : 'No API key is needed or sent.'} Enabling chat does not contact {provider.name}.</small>
  </form>;
}

type ConversationProps = Pick<Props, 'context' | 'namespace' | 'onReviewYAML'> & { resourceId: string; provider: AIProvider; session: AISession; visible: boolean };
function redact(text: string, key: string): string {
  // Don't mask empty keys or expand a turn beyond REPLY_LIMIT for short opaque keys.
  return key ? text.replaceAll(key, '•'.repeat(Math.min(3, key.length))) : text;
}

function scopedAction(value: unknown, context: string, namespace: string): value is CopilotActionPlan {
  if (!value || typeof value !== 'object') return false;
  const plan = value as Record<string, unknown>;
  const isPayload = (p: unknown) => !!p && typeof p === 'object' && !Array.isArray(p);
  return plan.context === context && typeof plan.namespace === 'string' && (!namespace || plan.namespace === namespace) &&
    plan.demo === (context === DEMO) &&
    ['id', 'apiVersion', 'kind', 'name', 'resource'].every(key => typeof plan[key] === 'string' && !!plan[key]) &&
    ((plan.operation === 'create' && isPayload(plan.object) && plan.patch === undefined) ||
      (plan.operation === 'patch' && isPayload(plan.patch) && plan.object === undefined) ||
      (plan.operation === 'delete' && plan.object === undefined && plan.patch === undefined));
}

function ArchivedAction({ plan, status }: { plan: CopilotActionPlan; status?: CopilotActionStatus }) {
  const payload = plan.object ?? plan.patch;
  return <div className="ai-archived-action">
    <strong>{plan.operation} {plan.kind}/{plan.name}</strong>
    <p>{plan.context} · {plan.namespace || 'cluster-scoped'} · {plan.apiVersion} · {plan.resource}</p>
    {payload != null && <details className="ai-code"><summary>Reviewed payload</summary><pre tabIndex={0}>{plan.payloadText ?? JSON.stringify(payload, null, 2)}</pre></details>}
    <p role="status">{status?.message || 'Not run. Archived proposals cannot be executed.'}</p>
  </div>;
}

function Conversation({ context, namespace, resourceId, provider, session, visible, onReviewYAML, thread }: ConversationProps & { thread: ChatThread }) {
  const { apiKey, model, baseUrl } = session;
  const { history, draft, pending, error, setDraft, archivedResource } = thread;
  const composer = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const voice = useVoiceDraft(setDraft, visible && !archivedResource);
  const transcript = useRef<HTMLDivElement>(null);
  const reading = useRef({ top: 0, following: true });
  useLayoutEffect(() => {
    const el = transcript.current;
    if (!el || !visible) return;
    // Hidden panels have no layout. Restore the reader's position only after
    // Chat is visible, including when a reply finished in Configuration.
    const followLatest = () => {
      if (!reading.current.following) return;
      el.scrollTop = history.length || pending ? el.scrollHeight : 0;
      reading.current.top = el.scrollTop;
    };
    if (reading.current.following) followLatest();
    else el.scrollTop = reading.current.top;
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(followLatest);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible, history, pending]);
  const length = lengthOf(draft), hasKey = !!apiKey && draft.includes(apiKey);
  const sendable = !archivedResource && !!draft.trim() && length <= USER_LIMIT && !hasKey && !pending;
  async function send() {
    if (!sendable) return;
    const controller = thread.start();
    if (!controller) return;
    voice.discard();
    const user = { role: 'user' as const, content: draft.trim() };
    // Keep Atlas action IDs, payloads, and execution results out of provider history.
    const messages = [...history.slice(-8).map(({ role, content }) => ({ role, content })), user];
    try {
      const response = await fetch(`/api/ai/chat?${new URLSearchParams({ context, namespace })}`, {
        method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal,
        headers: { ...(provider.requiresKey && { Authorization: `Bearer ${apiKey}` }), 'X-Atlas-Action': 'ai', 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ provider: provider.id, model, expectedBaseUrl: baseUrl, resourceId, messages }),
      });
      if (controller.signal.aborted) return;
      const body = await response.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (!response.ok || typeof body?.error === 'string') {
        const detail = typeof body?.error === 'string' ? redact(body.error, apiKey).slice(0, 600) : '';
        thread.finish(controller, { error: detail || `Request failed (HTTP ${response.status}).` });
      } else if (typeof body?.reply !== 'string' || !body.reply.trim() || lengthOf(body.reply) > REPLY_LIMIT) {
        thread.finish(controller, { error: 'The server returned an empty, invalid, or oversized reply.' });
      } else {
        const action = scopedAction(body.action, context, namespace) ? body.action : undefined;
        const actionError = typeof body.actionError === 'string' ? redact(body.actionError, apiKey).slice(0, 600) : undefined;
        thread.finish(controller, { user, reply: { role: 'assistant', content: redact(body.reply, apiKey), action, actionError } });
      }
    } catch {
      if (!controller.signal.aborted) thread.finish(controller, { error: 'Could not reach the chat service.' });
    }
  }
  return <>
    <div role="log" aria-label="Chat transcript" className="ai-transcript" aria-live="polite" tabIndex={0} ref={transcript}
      onScroll={e => {
        const el = e.currentTarget;
        // A scroll event from our own follow can arrive *after* a resize.
        // An unchanged top is not the reader moving away from the latest turn.
        if (visible && el.clientHeight && el.scrollTop !== reading.current.top)
          reading.current = { top: el.scrollTop, following: el.scrollHeight - el.clientHeight - el.scrollTop <= 4 };
      }}>
      {!history.length && !pending && !archivedResource && <div className="ai-starters">
        <Sparkles className="ai-starter-icon" aria-hidden="true"/>
        <h3>Start with a question</h3>
        <p>Investigate a resource or ask to create, modify, or delete one. Review the manual command before running a change.</p>
        <div>{suggestions.map(([label, prompt]) => <button key={label} type="button" onClick={() => {
          setDraft(prompt); composer.current?.focus();
        }}>{label}</button>)}</div>
      </div>}
      {history.map((m, i) => <article key={i} className={`ai-turn ai-${m.role}`}>
        <h3 className="ai-speaker">{m.role === 'user' ? <><UserRound aria-hidden="true"/>You</> : <><Sparkles aria-hidden="true"/>{provider.name}</>}</h3>
        {m.role === 'user' ? <p className="ai-literal">{m.content}</p> : <>
          <ChatReply text={m.content} onReviewYAML={onReviewYAML}/>
          {m.actionError && <p className="ai-error">{m.actionError}</p>}
          {m.action && (archivedResource
            ? <ArchivedAction plan={m.action} status={m.actionStatus}/>
            : <CopilotActionCard plan={m.action} status={m.actionStatus} onStatus={(status: CopilotActionStatus) => thread.setActionStatus(i, status)}/>)}
        </>}
      </article>)}
      {pending && <article className="ai-turn ai-user"><h3 className="ai-speaker"><UserRound aria-hidden="true"/>You</h3><p className="ai-literal">{draft.trim()}</p></article>}
      {archivedResource && draft && <article className="ai-turn ai-user"><h3 className="ai-speaker">Unsent draft</h3><p className="ai-literal">{redact(draft, apiKey)}</p></article>}
    </div>
    {archivedResource ? <div className="ai-archive-note">
      <strong>Read-only archive · {archivedResource}</strong>
      <p>The focused resource was removed or replaced. New chat starts empty in All resources in scope.</p>
    </div> : <form className="ai-compose" onSubmit={e => { e.preventDefault(); void send(); }}>
      <div className="ai-compose-heading"><label htmlFor="atlas-ai-question">Your question</label>
        <small id="atlas-ai-count">{length} / {USER_LIMIT} characters</small></div>
      <textarea id="atlas-ai-question" ref={composer} value={draft} disabled={!!pending} rows={2} spellCheck={false} autoComplete="off"
        aria-describedby="atlas-ai-keys atlas-ai-count" aria-invalid={length > USER_LIMIT || hasKey}
        placeholder="Ask about this scope. Leave out credentials and sensitive data."
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={e => {
          if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey ||
            composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
          e.preventDefault();
          if (sendable && !e.repeat) void send();
        }}
        onChange={e => setDraft(e.target.value)}/>
      <div className="ai-controls">
        <small id="atlas-ai-keys">Enter to send · Shift+Enter for a new line</small>
        <button type="button" className="ai-mic" aria-describedby="atlas-ai-voice-help" aria-pressed={voice.phase !== 'idle'}
          disabled={!voice.supported || !!pending || voice.phase === 'stopping'} onClick={voice.toggle}>
          {voice.phase === 'idle' ? <><Mic aria-hidden="true"/>Voice typing</> : <><Square aria-hidden="true"/>Stop voice typing</>}
        </button>
        {pending ? <><span role="status">Waiting for {provider.name}…</span><button type="button" onClick={() => thread.cancel()}>Cancel</button></>
          : <button type="submit" className="ai-primary" disabled={!sendable}><Send aria-hidden="true"/>Send</button>}
      </div>
      <small id="atlas-ai-voice-help">{voice.supported
        ? 'Your browser may send audio to its speech service.'
        : 'This browser doesn’t support voice typing.'}</small>
      <small className="ai-voice-status" role="status">{voice.status}</small>
      {(hasKey || length > USER_LIMIT || error) && <div className="ai-feedback" role="alert" tabIndex={0}>
        {hasKey && <p>Remove your API key from the question before sending.</p>}
        {length > USER_LIMIT && <p>Shorten the question to {USER_LIMIT} characters or fewer.</p>}
        {error && <p>{error} Edit the question or send again to retry.</p>}
      </div>}
    </form>}
  </>;
}

function ScopedChat({ resources, resourcesComplete = true, history, modelReady, ...conversation }: Omit<ConversationProps, 'resourceId'> & Pick<Props, 'resources' | 'resourcesComplete' | 'history'> & { modelReady: boolean }) {
  const { context, namespace, session } = conversation;
  useSyncExternalStore(history.subscribe, history.snapshot);
  const scope = history.scope(context, namespace), { resourceId } = scope;
  const choices = useMemo(() => resources.filter(r => !namespace || r.namespace === namespace), [resources, namespace]);
  const inventory = useMemo(() => new Map(choices.map(r => [r.id, r])), [choices]);
  // Capture identity when a resource becomes focused as well as on snapshot updates.
  useLayoutEffect(() => { scope.reconcileResources(inventory, resourcesComplete); }, [scope, inventory, resourceId, resourcesComplete]);
  const missing = !!resourceId && !inventory.has(resourceId);
  const list = modelReady && !missing ? scope.conversations(session.model) : null;
  return <>
    <div className="ai-chat-tools">
      <div className="ai-focus">
        <label htmlFor="atlas-ai-focus"><ScanLine aria-hidden="true"/>Resource focus <small>(optional)</small></label>
        <select id="atlas-ai-focus" value={resourceId} onChange={e => scope.selectResource(e.target.value)}>
          <option value="">All resources in scope</option>
          {missing && <option value={resourceId}>Waiting for resource…</option>}
          {choices.map(r => <option key={r.id} value={r.id}>{r.kind} / {r.name}{!namespace && ` · ${r.namespace || 'cluster-scoped'}`}</option>)}
        </select>
      </div>
      {list && <div className="ai-session-picker">
        <label htmlFor="atlas-ai-conversation">Conversation</label>
        <select id="atlas-ai-conversation" value={list.selected} onChange={e => list.select(Number(e.target.value))}>
          {list.threads.map((thread, index) => <option key={index} value={index + 1}>
            {thread.archivedResource && `Archive ${index + 1} · ${thread.archivedResource} · `}{thread.title(session.apiKey)}</option>)}
        </select>
        <button type="button" onClick={() => list.newChat()}><Plus aria-hidden="true"/>New chat</button>
      </div>}
    </div>
    {list
      ? <Conversation key={JSON.stringify([resourceId, session.model, list.selected])} {...conversation} thread={list.active} resourceId={resourceId}/>
      : <p role="status">{missing ? 'Waiting for inventory to confirm the focused resource.' : 'Enter a model ID to continue.'}</p>}
  </>;
}

function Disclosure({ provider, demo }: { provider: AIProvider; demo: boolean }) {
  const local = provider.id === 'ollama-local', gateway = provider.id === 'openrouter' || provider.id === 'litellm';
  return <div className="ai-disclosure">
    <strong>{local ? 'A local Ollama endpoint does not guarantee offline processing.'
      : gateway ? `${provider.name} is a gateway that can route requests to upstream providers.`
      : provider.id === 'openai' ? 'OpenAI is an external, paid service.' : `${provider.name} is an external service. API charges may apply.`}</strong>
    {local && <p>Local models run on the Ollama server; cloud-backed models can forward your data to Ollama Cloud.</p>}
    {gateway && <p>The selected model or alias determines the upstream destination. Its data handling and billing may differ from the gateway’s.</p>}
    <p>When you send a message, Atlas sends {provider.name} your chat (up to the latest 9 messages), the selected namespace,
      and a bounded summary of resource names, kinds, statuses, relationships, and diagnostic metadata.
      Atlas does not include logs, full manifests, Secret values, or kubeconfig in that summary. Anything you type in chat is sent.
      Only sending a message contacts this destination.</p>
    <p>{demo && (provider.id === 'openai' ? 'Demo uses sample resources, but model-assisted answers still make a real, billable OpenAI request. '
      : `Demo uses sample resources, but model-assisted answers still make a real request to ${provider.name}. `)}
      Sending a message does not change Kubernetes. If a reply includes an action, review its target and details;
      clicking the action button is the write step.{demo && ' In Demo this only simulates the change.'}
      {' '}Reviewing YAML opens an editable draft in Deploy; it does not apply anything.</p>
  </div>;
}

export function AIChat({ context, namespace, resources, resourcesComplete, history, session, setSession, onReviewYAML }: Props) {
  const [providers, setProviders] = useState<AIProvider[] | null>(null);
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  type Panel = 'chat' | 'configuration';
  const [requestedPanel, setRequestedPanel] = useState<Panel>('chat');
  const chatTab = useRef<HTMLButtonElement>(null), configTab = useRef<HTMLButtonElement>(null);
  const lastChatControl = useRef<WeakRef<HTMLElement> | null>(null);
  const focusOnOpen = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    fetchProviders(controller.signal).then(catalog => {
      if (controller.signal.aborted) return;
      setSession(saved => reconcileSession(catalog, saved));
      setProviders(catalog);
    }).catch(() => {
      if (controller.signal.aborted) return;
      setSession(null);
      setFailed(true);
    });
    return () => controller.abort();
  }, [attempt, setSession]);
  function retry() {
    setFailed(false); setProviders(null); setAttempt(n => n + 1);
  }
  const provider = providers?.find(p => p.id === session?.provider && p.baseUrl === session?.baseUrl);
  const modelReady = !!session?.model.trim() && session.model === session.model.trim();
  const chatAvailable = !!provider && !provider.error && !!session?.enabled && modelReady;
  const panel = chatAvailable ? requestedPanel : 'configuration';
  useLayoutEffect(() => {
    if (panel === 'chat' && focusOnOpen.current) {
      focusOnOpen.current = false;
      const el = lastChatControl.current?.deref();
      (el?.isConnected && !el.matches(':disabled') ? el : chatTab.current)?.focus({ preventScroll: true });
    }
  }, [panel]);
  return <section className="atlas-ai" aria-label="Cluster Copilot">
    <header className="ai-header">
      <div className="ai-heading"><Sparkles aria-hidden="true"/><div><h2>{panel === 'chat' ? 'Conversation' : 'Copilot settings'}</h2>
        <div className="ai-scope"><span title={context === DEMO ? 'Demo · sample inventory' : context}>{context === DEMO ? 'Demo · sample inventory' : `Live context · ${context}`}</span>
          <span title={namespace || 'All namespaces'}>Namespace · {namespace || 'All namespaces'}</span>
          {panel === 'chat' && provider && <span className="ai-connection" title={`${provider.name} · ${session?.model}`}>{provider.name} · {session?.model}</span>}</div>
      </div></div>
      <div role="tablist" aria-label="Copilot panels" className="ai-tabs" onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = !chatAvailable || event.key === 'End' ? 'configuration' : event.key === 'Home' ? 'chat' : panel === 'chat' ? 'configuration' : 'chat';
        setRequestedPanel(next);
        (next === 'chat' ? chatTab : configTab).current?.focus();
      }}>
        {(['chat', 'configuration'] as const).map(id => <button key={id} role="tab" type="button" id={`atlas-ai-tab-${id}`}
          ref={id === 'chat' ? chatTab : configTab} aria-controls={`atlas-ai-panel-${id}`} aria-selected={panel === id}
          tabIndex={panel === id ? 0 : -1} disabled={id === 'chat' && !chatAvailable}
          onClick={() => { focusOnOpen.current = panel !== id && id === 'chat'; setRequestedPanel(id); }}>
          {id === 'chat' ? <><MessageSquare aria-hidden="true"/>Chat</> : <><Settings2 aria-hidden="true"/>Configuration</>}
        </button>)}
      </div>
    </header>
    <div role="tabpanel" className="ai-config-panel" id="atlas-ai-panel-configuration" aria-labelledby="atlas-ai-tab-configuration" hidden={panel !== 'configuration'} tabIndex={0}>
    {panel === 'configuration' && (failed ? <div className="ai-error" role="alert">Could not load the AI provider catalog from Atlas.
      <button type="button" onClick={retry}>Retry provider catalog</button></div>
    : !provider || !session ? <p role="status">Loading providers from Atlas…</p>
    : <div className="ai-config-content">
      <div className="ai-config-intro"><span className="ai-kicker">Configuration</span><h3>Connection settings</h3>
        <p>Choose the provider and model that will receive your questions.</p></div>
      <div className="ai-config">
        <div><label htmlFor="atlas-ai-provider">Provider</label>
          <select id="atlas-ai-provider" value={provider.id} onChange={e => {
            const next = providers?.find(p => p.id === e.currentTarget.value);
            if (next) setSession(newSession(next));
          }}>{providers?.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
        <div><label htmlFor="atlas-ai-model">Model ID</label>
          <input id="atlas-ai-model" maxLength={256} value={session.model} disabled={!!provider.error} onChange={e => setSession({ ...session, model: e.target.value })}
            autoComplete="off" autoCapitalize="off" spellCheck={false} aria-invalid={session.enabled && !modelReady}
            aria-describedby={session.enabled && !modelReady ? 'atlas-ai-model-help atlas-ai-model-error' : 'atlas-ai-model-help'}
            placeholder={provider.id === 'litellm' ? 'Enter a proxy model alias' : 'Enter a model ID'}/></div>
        <p className="ai-destination">Destination <code>{provider.baseUrl || 'Not configured'}</code></p>
        <small id="atlas-ai-model-help">{provider.id === 'litellm'
          ? <>Enter a model alias configured on this LiteLLM proxy. To change the destination, set <code>ATLAS_LITELLM_BASE_URL</code> in Compose’s .env and recreate Atlas. </>
          : provider.id === 'ollama-local'
            ? <>Use an installed model name from <code>ollama list</code>. To change the server, set <code>ATLAS_OLLAMA_LOCAL_BASE_URL</code> in Compose’s .env and recreate Atlas. </>
            : ''}
          Changing provider forgets your key and chats. Each model and resource scope has its own conversations.</small>
        {session.enabled && !modelReady && <p className="ai-error" id="atlas-ai-model-error" role="status">Enter a model ID without leading or trailing spaces to open Chat.</p>}
      </div>
      {provider.error ? <div className="ai-error" role="alert">{provider.name} is unavailable: {provider.error}
        <button type="button" onClick={retry}>Retry provider catalog</button></div>
      : <>
        <div className="ai-settings-section"><h4>What gets shared</h4><Disclosure provider={provider} demo={context === DEMO}/></div>
        <div className="ai-settings-section"><h4>Session access</h4>
        {session.enabled
          ? <div className="ai-enabled"><p>Chats stay in this tab while you navigate. Disabling chat or reloading the tab clears them.</p>
            <button type="button" onClick={() => { setRequestedPanel('configuration'); setSession({ ...session, apiKey: '', enabled: false }); configTab.current?.focus(); }}>
              {provider.requiresKey ? 'Disable & forget key' : 'Disable Cluster Copilot'}</button></div>
          : <KeySetup key={provider.id} provider={provider} modelReady={modelReady} onEnable={apiKey => {
            focusOnOpen.current = true;
            setRequestedPanel('chat'); setSession({ ...session, apiKey, enabled: true });
          }}/>}</div>
      </>}
    </div>)}
    </div>
    <div role="tabpanel" className="ai-chat-panel" id="atlas-ai-panel-chat" aria-labelledby="atlas-ai-tab-chat" hidden={panel !== 'chat'}
      onFocusCapture={e => { lastChatControl.current = new WeakRef(e.target); }}>
      {provider && !provider.error && session?.enabled && <ScopedChat key={JSON.stringify([provider.id, provider.baseUrl, context, namespace])}
        {...{ context, namespace, resources, resourcesComplete, history, session, provider, modelReady, onReviewYAML }} visible={panel === 'chat'}/>}
    </div>
  </section>;
}
