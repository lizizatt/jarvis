import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ArrowLeft, Mic, RotateCcw, Square, Volume2, VolumeX } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { AmbientSigil } from '../components/Sigil';
import type { VoiceSourceStatus } from '../types';
import { microphoneAvailable, startRecording, type Recorder } from '../voice/recorder';
import { Speaker } from '../voice/speaker';

type Phase = 'idle' | 'recording' | 'transcribing' | 'thinking' | 'speaking';
interface Line { role: 'user' | 'assistant'; text: string }

const SPEAK_KEY = 'jarvis.voice.speak';
const MIN_HOLD_MS = 300;
const MAX_RECORDING_MS = 55_000;
const STATUS: Record<Phase, string> = {
  idle: 'Hold to talk', recording: 'Listening… release to send', transcribing: 'Transcribing…', thinking: 'Thinking…', speaking: 'Speaking…',
};

export function Voice() {
  const [phase, setPhase] = useState<Phase>('idle');
  const [lines, setLines] = useState<Line[]>([]);
  const [sources, setSources] = useState<VoiceSourceStatus[]>([]);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [speak, setSpeak] = useState(() => localStorage.getItem(SPEAK_KEY) !== 'false');
  const sessionId = useRef<string | undefined>(undefined);
  const recorder = useRef<Recorder | null>(null);
  const starting = useRef(false);
  const pressedAt = useRef(0);
  // Bumped to invalidate a microphone start, a pending reply's speech, or the whole conversation.
  const attempt = useRef(0);
  const halts = useRef(0);
  const conversation = useRef(0);
  const turnAbort = useRef<AbortController | null>(null);
  const limit = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const speaker = useRef(new Speaker((text, signal) => api.voiceSpeech(text, signal)));
  const speakRef = useRef(speak);
  const microphone = microphoneAvailable();
  const busy = phase === 'transcribing' || phase === 'thinking';

  const halt = useCallback(() => {
    attempt.current++;
    halts.current++;
    starting.current = false;
    clearTimeout(limit.current);
    recorder.current?.cancel();
    recorder.current = null;
    speaker.current.stop();
    setPhase((current) => current === 'recording' || current === 'speaking' ? 'idle' : current);
  }, []);

  const forget = useCallback(() => {
    conversation.current++;
    turnAbort.current?.abort();
    turnAbort.current = null;
    if (sessionId.current) void api.voiceEnd(sessionId.current).catch(() => undefined);
    sessionId.current = undefined;
  }, []);

  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'hidden') halt(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => { document.removeEventListener('visibilitychange', onVisibility); halt(); forget(); };
  }, [halt, forget]);

  function toggleSpeak() {
    const next = !speak;
    setSpeak(next);
    speakRef.current = next;
    localStorage.setItem(SPEAK_KEY, String(next));
    if (!next) speaker.current.stop();
  }

  async function ask(text: string) {
    const current = conversation.current;
    const quiet = halts.current;
    const controller = new AbortController();
    turnAbort.current = controller;
    setError('');
    setLines((existing) => [...existing, { role: 'user', text }]);
    setPhase('thinking');
    try {
      let turn;
      try { turn = await api.voiceTurn(text, sessionId.current, controller.signal); }
      catch (reason) {
        // The server forgets conversations on restart and after an hour idle.
        if ((reason as { status?: number }).status !== 404 || !sessionId.current) throw reason;
        sessionId.current = undefined;
        turn = await api.voiceTurn(text, undefined, controller.signal);
      }
      if (current !== conversation.current) return;
      sessionId.current = turn.sessionId;
      setSources(turn.sources);
      setLines((existing) => [...existing, { role: 'assistant', text: turn.reply }]);
      // Not document.visibilityState: some embedded browsers report a focused page as hidden.
      if (speakRef.current && quiet === halts.current) {
        setPhase('speaking');
        await speaker.current.speak(turn.reply);
      }
    } catch (reason) {
      if (current !== conversation.current) return;
      setError(message(reason));
    } finally {
      if (turnAbort.current === controller) turnAbort.current = null;
    }
    if (current === conversation.current) setPhase((now) => now === 'recording' ? now : 'idle');
  }

  async function press() {
    if (busy || recorder.current || starting.current) return;
    speaker.current.stop();
    speaker.current.unlock();
    setError('');
    pressedAt.current = Date.now();
    const mine = ++attempt.current;
    starting.current = true;
    setPhase('recording');
    try {
      const started = await startRecording();
      if (mine !== attempt.current) { started.cancel(); return; }
      starting.current = false;
      recorder.current = started;
      limit.current = setTimeout(() => void release(), MAX_RECORDING_MS);
    } catch (reason) {
      if (mine !== attempt.current) return;
      starting.current = false;
      setPhase('idle');
      setError(`Microphone unavailable: ${message(reason)}`);
    }
  }

  async function release() {
    clearTimeout(limit.current);
    const active = recorder.current;
    if (!active) {
      if (starting.current) {
        attempt.current++;
        starting.current = false;
        setPhase('idle');
        setError('Hold the button while you speak.');
      }
      return;
    }
    recorder.current = null;
    if (Date.now() - pressedAt.current < MIN_HOLD_MS) {
      active.cancel();
      setPhase('idle');
      setError('Hold the button while you speak.');
      return;
    }
    setPhase('transcribing');
    try {
      const { text } = await api.voiceTranscribe(await active.stop());
      if (!text.trim()) { setPhase('idle'); setError('I did not catch that. Try again.'); return; }
      await ask(text.trim());
    } catch (reason) {
      setPhase('idle');
      setError(message(reason));
    }
  }

  function onTalkKey(event: KeyboardEvent<HTMLButtonElement>, down: boolean) {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    if (down && !event.repeat) void press();
    if (!down) void release();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    speaker.current.stop();
    speaker.current.unlock();
    setDraft('');
    void ask(text);
  }

  function restart() {
    halt();
    forget();
    setPhase('idle');
    setLines([]);
    setSources([]);
    setError('');
  }

  const unavailable = sources.filter((source) => !source.ok);
  return <main className="detail-page voice-page" data-testid="voice">
    <AmbientSigil />
    <header className="detail-header">
      <Link to="/" className="icon-button" aria-label="Back to repositories"><ArrowLeft /></Link>
      <div><h1>Voice</h1><p>Ask about your repositories and connected sources. Read-only.</p></div>
      <button className="icon-button" aria-label={speak ? 'Mute spoken replies' : 'Speak replies'} aria-pressed={speak} onClick={toggleSpeak}>{speak ? <Volume2 /> : <VolumeX />}</button>
      <button className="icon-button" aria-label="New conversation" disabled={busy} onClick={restart}><RotateCcw /></button>
    </header>
    <div className="detail-content voice-content">
      <ol className="voice-log" aria-label="Conversation">
        {lines.map((line, index) => <li key={index} className={`voice-line ${line.role}`}><span className="sr-only">{line.role === 'user' ? 'You' : 'Jarvis'}: </span>{line.text}</li>)}
      </ol>
      {!lines.length && <div className="empty"><p>Hold the button and ask something like "What is Planner working on?"</p></div>}
      {unavailable.length > 0 && <div className="notice" role="status">Unavailable: {unavailable.map((source) => `${source.name} (${source.error ?? 'error'})`).join(', ')}</div>}
      {error && <div className="notice error" role="alert">{error}</div>}
      {!microphone && <div className="notice">The microphone needs HTTPS or localhost in a supported browser. You can still type.</div>}
      <div className="voice-controls">
        <p className="voice-status" aria-live="polite">{STATUS[phase]}</p>
        {phase === 'speaking'
          ? <button type="button" className="voice-talk" data-phase={phase} onClick={() => speaker.current.stop()}><Square />Stop speaking</button>
          : <button type="button" className="voice-talk" data-phase={phase} disabled={!microphone || busy}
            onPointerDown={(event) => { event.currentTarget.setPointerCapture?.(event.pointerId); void press(); }}
            onPointerUp={() => void release()} onPointerCancel={() => void release()}
            onKeyDown={(event) => onTalkKey(event, true)} onKeyUp={(event) => onTalkKey(event, false)}
            onBlur={() => { if (recorder.current || starting.current) void release(); }}
            onContextMenu={(event) => event.preventDefault()}><Mic />Hold to talk</button>}
        <form className="voice-type" onSubmit={submit}>
          <label className="sr-only" htmlFor="voice-text">Type a question</label>
          <input id="voice-text" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="Or type a question" disabled={busy} />
          <button className="button secondary" type="submit" disabled={busy || !draft.trim()}>Ask</button>
        </form>
      </div>
    </div>
  </main>;
}

function message(reason: unknown): string {
  const text = reason instanceof Error ? reason.message : String(reason);
  try { return (JSON.parse(text) as { error?: string }).error ?? text; } catch { return text; }
}
