const ids = ['openai', 'anthropic', 'gemini', 'ollama-cloud', 'ollama-local', 'openrouter', 'litellm'] as const;
type ProviderId = typeof ids[number];

export type AIProvider = {
  id: ProviderId; name: string; model: string; baseUrl: string; requiresKey: boolean; error?: string;
};
export type AISession = {
  provider: ProviderId; model: string; baseUrl: string; apiKey: string; enabled: boolean;
};

// Credentials, defaults and destinations must never be guessed when the catalog is unavailable.
export async function fetchProviders(signal: AbortSignal): Promise<AIProvider[]> {
  const res = await fetch('/api/ai/providers', {
    method: 'GET', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal, headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error('Unavailable catalog');
  const { providers } = await res.json();
  if (!Array.isArray(providers) || !providers.length || providers.some(p =>
    !p || !ids.includes(p.id) || typeof p.name !== 'string' || !p.name.trim() ||
    typeof p.model !== 'string' || typeof p.baseUrl !== 'string' || (!p.error && !p.baseUrl.trim()) ||
    (p.error !== undefined && typeof p.error !== 'string') || p.requiresKey !== (p.id !== 'ollama-local')
  ) || new Set(providers.map(p => p.id)).size !== providers.length) throw new Error('Invalid catalog');
  return providers;
}

export function newSession(p: AIProvider): AISession {
  return { provider: p.id, model: p.model, baseUrl: p.baseUrl, apiKey: '', enabled: false };
}

export function reconcileSession(providers: AIProvider[], saved: AISession | null): AISession {
  const p = providers.find(p => p.id === saved?.provider) ?? providers.find(p => p.id === 'openai') ?? providers[0];
  if (saved && saved.provider === p.id && saved.baseUrl === p.baseUrl && !p.error) return saved;
  return newSession(p);
}

export function validKey(p: AIProvider, key: string) {
  if (!p.requiresKey) return key === '';
  return key.length > 0 && key.length <= 2048 && !/[^!-~]/.test(key)
    && (p.id !== 'openai' || (key.startsWith('sk-') && key.length > 3));
}
