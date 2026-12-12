import { useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';

// SpeechRecognition is not in TypeScript's standard DOM library. Use only the
// subset we need; WebKit-based browsers can expose the prefixed constructor.
type SpeechResult = { isFinal: boolean; 0?: { transcript: string } };
type Recognition = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { resultIndex: number; results: ArrayLike<SpeechResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};
type SpeechConstructor = new () => Recognition;
type SpeechWindow = Window & { SpeechRecognition?: SpeechConstructor; webkitSpeechRecognition?: SpeechConstructor };

// One button press can span many browser recognition cycles.
const FIRST_RETRY_MS = 200, MAX_RETRY_MS = 2000;
type Session = {
  recognition: Recognition | null;
  timer: number | null;
  retryMs: number;
  stopping: boolean;
  hasTranscript: boolean;
};

function releaseRecognition(session: Session, abort: boolean) {
  const r = session.recognition;
  if (!r) return;
  session.recognition = null;
  r.onresult = r.onerror = r.onend = null;
  if (abort) { try { r.abort(); } catch { /* The browser may have already ended this cycle. */ } }
}

function failureMessage(code: string) {
  switch (code) {
    case 'not-allowed': case 'service-not-allowed': return 'Microphone or speech recognition permission was denied. You can still type.';
    case 'audio-capture': return 'No microphone is available. Connect one or type your question.';
    case 'network': return 'The browser’s speech service could not be reached. You can still type.';
    default: return 'Voice typing is unavailable right now. You can still type.';
  }
}

export function useVoiceDraft(setDraft: Dispatch<SetStateAction<string>>, visible: boolean) {
  const browser = typeof window !== 'undefined' ? window as SpeechWindow : undefined;
  const Speech = browser?.SpeechRecognition ?? browser?.webkitSpeechRecognition;
  const supported = typeof Speech === 'function';
  const active = useRef<Session | null>(null);
  const [phase, setPhase] = useState<'idle' | 'listening' | 'stopping'>('idle');
  const [status, setStatus] = useState('');

  function invalidate() {
    const session = active.current;
    if (!session) return;
    active.current = null;
    if (session.timer !== null) window.clearTimeout(session.timer);
    releaseRecognition(session, true);
  }
  function finish(message: string) {
    invalidate();
    setPhase('idle');
    setStatus(message);
  }
  function discard() { finish(''); }
  useLayoutEffect(() => {
    discard();
    if (!visible) return;
    const visibilityChanged = () => { if (document.hidden) discard(); };
    document.addEventListener('visibilitychange', visibilityChanged);
    window.addEventListener('pagehide', discard);
    return () => {
      document.removeEventListener('visibilitychange', visibilityChanged);
      window.removeEventListener('pagehide', discard);
      invalidate();
    };
  }, [visible, Speech, setDraft]); // A different draft owner must not inherit the previous microphone session.

  function stopped(session: Session) {
    finish(session.hasTranscript ? 'Voice typing finished. Review your draft before sending.' : 'Voice typing stopped without a transcript.');
  }

  function toggle() {
    const current = active.current;
    if (current) {
      if (current.stopping) return;
      current.stopping = true;
      if (!current.recognition) { stopped(current); return; } // Between cycles; nothing left to flush.
      setPhase('stopping');
      setStatus('Finishing voice typing…');
      try { current.recognition.stop(); } // Keep accepting this cycle's final results until end.
      catch { stopped(current); }
      return;
    }

    if (!supported || !visible || document.hidden) return;
    const session: Session = { recognition: null, timer: null, retryMs: FIRST_RETRY_MS, stopping: false, hasTranscript: false };
    active.current = session;
    setPhase('listening');
    setStatus('Listening… Press Stop when finished.');
    const startCycle = () => {
      if (active.current !== session || session.stopping) return;
      session.timer = null;
      if (document.hidden) { discard(); return; }
      try {
        const r = new Speech();
        session.recognition = r;
        const isCurrent = () => active.current === session && session.recognition === r;
        r.continuous = true;
        r.interimResults = false;
        r.lang = document.documentElement.lang || navigator.language;
        // Result indexes are cumulative within one cycle and start at zero in the next.
        const received = new Set<number>();
        r.onresult = ({ resultIndex, results }) => {
          if (!isCurrent()) return;
          const words: string[] = [];
          for (let i = resultIndex; i < results.length; i++) {
            if (!results[i].isFinal || received.has(i)) continue;
            const text = results[i][0]?.transcript.trim();
            if (text) { words.push(text); received.add(i); }
          }
          if (words.length) {
            session.hasTranscript = true;
            session.retryMs = FIRST_RETRY_MS;
            setDraft(previous => previous + (previous && !/\s$/.test(previous) ? ' ' : '') + words.join(' '));
          }
        };
        const endCycle = (abort: boolean) => {
          if (!isCurrent()) return;
          releaseRecognition(session, abort);
          if (session.stopping) { stopped(session); return; }
          session.timer = window.setTimeout(startCycle, session.retryMs);
          session.retryMs = Math.min(session.retryMs * 2, MAX_RETRY_MS);
        };
        r.onend = () => endCycle(false);
        r.onerror = ({ error }) => {
          if (!isCurrent()) return;
          if (error === 'no-speech') endCycle(true);
          else finish(failureMessage(error));
        };
        r.start();
      } catch (error) {
        finish(failureMessage(error instanceof DOMException && error.name === 'NotAllowedError' ? 'not-allowed' : ''));
      }
    };
    startCycle();
  }
  return { supported, phase, status, toggle, discard };
}
