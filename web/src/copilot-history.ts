import { useLayoutEffect, useMemo } from 'react';
import type { AISession } from './ai-providers';
import type { CopilotActionPlan, CopilotActionStatus } from './CopilotActionCard';
import { object, text, type Resource } from './model';

type UserMessage = { role: 'user'; content: string };
export type AssistantMessage = {
  role: 'assistant'; content: string; action?: CopilotActionPlan; actionStatus?: CopilotActionStatus; actionError?: string;
};

// The thread, not the mounted panel, owns its request and turn updates.
export class ChatThread {
  history: (UserMessage | AssistantMessage)[] = [];
  draft = '';
  error = '';
  pending: AbortController | null = null;
  archivedResource = '';
  private retired = false;
  constructor(readonly number: number, private changed: () => void) {}

  title(apiKey: string) {
    const text = this.history[0]?.content ?? this.draft;
    // Even an unsendable draft can contain a pasted key. Don't echo it in
    // the selector while the user is looking at another conversation.
    const chars = apiKey && text.includes(apiKey) ? [] : Array.from(text.trim().replace(/\s+/g, ' '));
    const prefix = this.history.length || this.pending ? '' : 'Draft: ';
    return `Chat ${this.number}${chars.length ? ` · ${prefix}${chars.slice(0, 52).join('')}${chars.length > 52 ? '…' : ''}` : ''}`;
  }
  setDraft = (value: string | ((previous: string) => string)) => {
    if (this.retired || this.archivedResource || this.pending) return;
    this.draft = typeof value === 'string' ? value : value(this.draft);
    this.error = '';
    this.changed();
  };
  start() {
    if (this.retired || this.archivedResource || this.pending) return null;
    this.error = '';
    const request = this.pending = new AbortController();
    this.changed();
    return request;
  }
  finish(request: AbortController, result: { user: UserMessage; reply: AssistantMessage } | { error: string }) {
    if (this.pending !== request) return;
    this.pending = null;
    if ('error' in result) this.error = result.error;
    else {
      this.history = [...this.history, result.user, result.reply];
      this.draft = '';
    }
    this.changed();
  }
  cancel() {
    this.pending?.abort();
    this.pending = null;
    this.error = 'Request canceled.';
    this.changed();
  }
  setActionStatus(index: number, status: CopilotActionStatus) {
    const message = this.history[index];
    if (this.retired || message?.role !== 'assistant' || !message.action) return;
    this.history = this.history.map((m, i) => i === index ? { ...message, actionStatus: status } : m);
    this.changed();
  }
  archive(label: string) {
    // Cancel inference against the vanished identity, preserving the unsent
    // draft. A write already dispatched still owns its callback on this turn.
    this.archivedResource = label;
    this.pending?.abort();
    this.pending = null;
  }
  retire() {
    this.retired = true;
    this.pending?.abort();
    this.pending = null;
    this.history = [];
    this.draft = this.error = this.archivedResource = '';
  }
}

class ChatList {
  threads: ChatThread[] = [];
  active: ChatThread;
  constructor(private changed: () => void) {
    this.active = this.append();
  }
  private append() {
    const thread = new ChatThread(this.threads.length + 1, this.changed);
    this.threads.push(thread);
    return thread;
  }
  newChat() { this.active = this.append(); this.changed(); }
  get selected() { return this.threads.indexOf(this.active) + 1; }
  select(slot: number) {
    const thread = this.threads[slot - 1];
    if (thread) { this.active = thread; this.changed(); }
  }
}

class ChatScope {
  resourceId = '';
  private lists = new Map<string, Map<string, ChatList>>();
  private identities = new Map<string, { label: string; uid: string }>();
  constructor(private changed: () => void) {}
  selectResource(id: string) { this.resourceId = id; this.changed(); }
  conversations(model: string, id = this.resourceId) {
    let models = this.lists.get(id);
    if (!models) this.lists.set(id, models = new Map());
    let list = models.get(model);
    if (!list) models.set(model, list = new ChatList(this.changed));
    return list;
  }
  reconcileResources(inventory: ReadonlyMap<string, Resource>, complete: boolean) {
    let changed = false;
    for (const [id, models] of this.lists) {
      if (!id) continue;
      const current = inventory.get(id), previous = this.identities.get(id);
      const uid = current ? text(object(current.manifest.metadata).uid) : '';
      if (current && !(previous?.uid && uid && previous.uid !== uid)) {
        this.identities.set(id, { label: `${current.kind} / ${current.name} · ${current.namespace || 'cluster-scoped'}`, uid: uid || previous?.uid || '' });
        continue;
      }
      if (!current && !complete) continue; // A partial/initial snapshot cannot establish deletion.
      for (const [model, list] of models) {
        for (const thread of list.threads) {
          if (!thread.history.length && !thread.draft) { thread.retire(); continue; }
          thread.archive(previous?.label || id);
          const destination = this.conversations(model, '');
          destination.threads.push(thread);
          if (this.resourceId === id && list.active === thread) destination.active = thread;
        }
      }
      this.lists.delete(id);
      this.identities.delete(id);
      if (this.resourceId === id) this.resourceId = '';
      changed = true;
    }
    if (complete && this.resourceId && !inventory.has(this.resourceId)) {
      this.resourceId = '';
      changed = true;
    }
    if (changed) this.changed();
  }
  clear() {
    this.lists.forEach(models => models.forEach(list => list.threads.forEach(thread => thread.retire())));
    this.lists.clear();
    this.identities.clear();
  }
}

export class CopilotHistory {
  private listeners = new Set<() => void>();
  private version = 0;
  private scopes = new Map<string, ChatScope>();
  snapshot = () => this.version;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  private changed = () => { this.version++; this.listeners.forEach(fn => fn()); };
  scope(context: string, namespace: string) {
    const key = JSON.stringify([context, namespace]);
    let scope = this.scopes.get(key);
    if (!scope) this.scopes.set(key, scope = new ChatScope(this.changed));
    return scope;
  }
  observeWorkspace(context: string, namespace: string, inventory: ReadonlyMap<string, Resource>, complete: boolean) {
    this.scopes.get(JSON.stringify([context, namespace]))?.reconcileResources(inventory, complete);
  }
  clear() {
    this.scopes.forEach(scope => scope.clear());
    this.scopes.clear();
  }
}

// Mounted at the app root. Neither credentials nor transcripts enter a storage
// API. Reauthorizing even the same provider/key creates a fresh history.
export function useCopilotHistory(session: AISession | null) {
  const history = useMemo(() => new CopilotHistory(), [session?.enabled, session?.provider, session?.baseUrl, session?.apiKey]);
  useLayoutEffect(() => () => history.clear(), [history]);
  return history;
}
