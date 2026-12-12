import { useCallback, useEffect, useState } from 'react';
import { DEMO, object, snapshotFrom, text, type Snapshot } from './model';

async function json(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, cache: 'no-store', headers: { Accept: 'application/json' } });
  if (!response.ok) {
    let detail = '';
    try { const data = object(await response.json()); detail = text(data.error || data.message).slice(0, 500); } catch { /* non-JSON backend error */ }
    throw Error(detail || `Request failed (${response.status} ${response.statusText}).`);
  }
  return response.json();
}
export function useContexts() {
  const [state, set] = useState<{contexts:string[]; demo:string; warning:string}>({contexts:[], demo:DEMO, warning:''});
  const [version, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let reading=false;
    const refresh = async () => {
      if (reading || document.hidden) return;
      reading=true;
      try {
        const result=await json('/api/contexts', controller.signal);
        if (controller.signal.aborted) return;
        if (!Array.isArray(result?.contexts)) throw Error('Invalid context discovery response.');
        set({ contexts: [...new Set<string>(result.contexts.filter((c: unknown) => typeof c === 'string' && c !== (result.demo || DEMO)))], demo: result.demo || DEMO, warning:text(result.warning) });
      } catch(error) {
        if (!controller.signal.aborted) set(old => ({ ...old, warning:`Context discovery: ${error instanceof Error?error.message:'Read failed'}` }));
      } finally { reading=false; }
    };
    void refresh();
    const timer=window.setInterval(refresh,10000);
    window.addEventListener('focus',refresh);
    document.addEventListener('visibilitychange',refresh);
    return () => {controller.abort();window.clearInterval(timer);window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',refresh);};
  }, [version]);
  return { ...state, retry: () => retry(x => x + 1) };
}
type Phase = 'loading'|'connecting'|'live'|'reconnecting'|'error'|'static';
type Live = { key:string; snapshot:Snapshot|null; phase:Phase; error:string; warnings:string[] };
const initial = (key:string): Live => ({key,snapshot:null,phase:'loading',error:'',warnings:[]});
export function useSnapshot(context:string, namespace:string) {
  const params = new URLSearchParams({context});
  if (namespace) params.set('namespace',namespace);
  const key = params.toString();
  const [generation, bump] = useState(0);
  const [state, set] = useState<Live>(() => initial(key));
  const refresh = useCallback(() => bump(n => n + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    let stream: EventSource | null = null;
    const update = (patch: Partial<Live>) => {
      if (!controller.signal.aborted) set(old => old.key === key ? {...old, ...patch} : {...initial(key), ...patch});
    };
    const warn = (message: string) => {
      if (!controller.signal.aborted) set(old => old.key !== key || old.warnings.includes(message) ? old : {...old, warnings:[...old.warnings, message].slice(-30)});
    };
    set(old => old.key === key ? {...old,phase:'loading',error:'',warnings:[]} : initial(key));
    (async () => {
      try {
        const snapshot = snapshotFrom(await json(`/api/snapshot?${key}`, controller.signal));
        if (controller.signal.aborted) return;
        update({snapshot, phase:'connecting'});
        if (typeof EventSource === 'undefined') { update({phase:'static'}); return; }
        stream = new EventSource(`/api/stream?${key}`);
        stream.onopen = () => update({phase:'live'});
        stream.onerror = () => update({phase:'reconnecting'});
        stream.addEventListener('snapshot', event => {
          if (controller.signal.aborted) return;
          try { update({snapshot:snapshotFrom(JSON.parse(event.data)), phase:'live', error:'', warnings:[]}); }
          catch { warn('An unreadable update was skipped. The last valid snapshot is still displayed.'); }
        });
        stream.addEventListener('warning', event => {
          if (controller.signal.aborted) return;
          try { warn(text(object(JSON.parse(event.data)).message) || 'The stream reported a warning.'); }
          catch { warn('The stream reported an unreadable warning.'); }
        });
      } catch (error) {
        if (!controller.signal.aborted) update({ phase:'error', error:error instanceof Error ? error.message : 'Snapshot unavailable.' });
      }
    })();
    return () => { controller.abort(); stream?.close(); };
  }, [key,generation]);
  return {...(state.key === key ? state : initial(key)), refresh};
}

export type Theme = 'system'|'light'|'dark';
export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    try { const t = localStorage.getItem('cluster-atlas.theme'); if (t === 'light' || t === 'dark') return t; } catch { /* storage disabled */ }
    return 'system';
  });
  const [systemDark, setSystem] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const update = () => setSystem(media.matches);
    media.addEventListener('change', update); update();
    return () => media.removeEventListener('change', update);
  }, []);
  const dark = theme === 'system' ? systemDark : theme === 'dark';
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    try { localStorage.setItem('cluster-atlas.theme',theme); } catch { /* storage disabled */ }
  }, [theme,dark]);
  return {theme,setTheme,dark};
}
