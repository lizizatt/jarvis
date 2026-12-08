import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../App';
import type { VoiceSourceStatus } from '../types';

const recorder = vi.hoisted(() => ({ available: false, deferred: false, stop: vi.fn(), cancel: vi.fn(),
  pending: [] as ((value: { stop: () => Promise<Blob>; cancel: () => void }) => void)[] }));
vi.mock('../voice/recorder', async (importOriginal) => ({
  ...await importOriginal<typeof import('../voice/recorder')>(),
  microphoneAvailable: () => recorder.available,
  startRecording: () => recorder.deferred ? new Promise((resolve) => { recorder.pending.push(resolve); })
    : Promise.resolve({ stop: recorder.stop, cancel: recorder.cancel }),
}));

class FakeAudio {
  static played: string[] = [];
  src = '';
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  pause = vi.fn();
  play() {
    if (!this.src.startsWith('data:')) { FakeAudio.played.push(this.src); queueMicrotask(() => this.onended?.()); }
    return Promise.resolve();
  }
}

const turn = (reply: string, sources: VoiceSourceStatus[] = [{ name: 'jarvis', ok: true, fetchedAt: '' }]) => new Response(JSON.stringify({ sessionId: 's1', reply, sources }));

const { createObjectURL, revokeObjectURL } = URL;

beforeEach(() => {
  FakeAudio.played = [];
  recorder.available = false;
  recorder.deferred = false;
  recorder.pending = [];
  recorder.stop.mockReset();
  recorder.cancel.mockReset();
  vi.stubGlobal('Audio', FakeAudio);
  URL.createObjectURL = (blob: Blob) => `blob:${blob.size}`;
  URL.revokeObjectURL = vi.fn();
  localStorage.clear();
  history.pushState({}, '', '/voice');
});
afterEach(() => { history.pushState({}, '', '/'); vi.unstubAllGlobals(); vi.restoreAllMocks(); Object.assign(URL, { createObjectURL, revokeObjectURL }); });

test('answers a typed question, keeps the session and reports unavailable sources', async () => {
  localStorage.setItem('jarvis.voice.speak', 'false');
  const bodies: unknown[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/voice/turns') {
      bodies.push(JSON.parse(String(init?.body)));
      return turn('Planner is running its tests.', [{ name: 'jarvis', ok: true, fetchedAt: '' }, { name: 'device', ok: false, fetchedAt: '', error: 'HTTP 503' }]);
    }
    return new Response('{}');
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  expect(await screen.findByText(/microphone needs HTTPS or localhost/)).toBeVisible();
  expect(screen.getByRole('button', { name: /Hold to talk/ })).toBeDisabled();

  await userEvent.type(screen.getByLabelText('Type a question'), 'What is Planner doing?');
  await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
  expect(await screen.findByText('Planner is running its tests.')).toBeVisible();
  expect(screen.getByText('What is Planner doing?')).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent('Unavailable: device (HTTP 503)');

  await userEvent.type(screen.getByLabelText('Type a question'), 'And now?');
  await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
  await waitFor(() => expect(bodies).toEqual([{ text: 'What is Planner doing?' }, { text: 'And now?', sessionId: 's1' }]));
  expect(fetchMock).not.toHaveBeenCalledWith('/api/voice/speech', expect.anything());
});

test('speaks each sentence of the reply and can be muted', async () => {
  const spoken: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/voice/turns') return turn('Heading two seven zero. Wind from the west.');
    if (String(input) === '/api/voice/speech') { spoken.push((JSON.parse(String(init?.body)) as { text: string }).text); return new Response(new Blob(['RIFF'])); }
    return new Response('{}');
  }));
  render(<App />);
  await userEvent.type(await screen.findByLabelText('Type a question'), 'Status?');
  await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
  await waitFor(() => expect(spoken).toEqual(['Heading two seven zero.', 'Wind from the west.']));
  await waitFor(() => expect(FakeAudio.played).toHaveLength(2));
  await userEvent.click(screen.getByRole('button', { name: 'Mute spoken replies' }));
  expect(localStorage.getItem('jarvis.voice.speak')).toBe('false');
});

test('push-to-talk transcribes the recording and asks the transcript', async () => {
  localStorage.setItem('jarvis.voice.speak', 'false');
  recorder.available = true;
  recorder.stop.mockResolvedValue(new Blob(['wav'], { type: 'audio/wav' }));
  const now = vi.spyOn(Date, 'now');
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/voice/transcribe') return new Response(JSON.stringify({ text: ' Is the board stale? ' }));
    if (String(input) === '/api/voice/turns') return turn('The board was refreshed two hours ago.');
    return new Response('{}');
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  const talk = await screen.findByRole('button', { name: /Hold to talk/ });

  now.mockReturnValue(1_000);
  fireEvent.pointerDown(talk);
  expect(await screen.findByText('Listening… release to send')).toBeVisible();
  now.mockReturnValue(1_100);
  fireEvent.pointerUp(talk);
  expect(await screen.findByText('Hold the button while you speak.')).toBeVisible();
  expect(recorder.cancel).toHaveBeenCalled();

  now.mockReturnValue(2_000);
  fireEvent.pointerDown(talk);
  await screen.findByText('Listening… release to send');
  now.mockReturnValue(4_000);
  fireEvent.pointerUp(talk);
  expect(await screen.findByText('The board was refreshed two hours ago.')).toBeVisible();
  expect(screen.getByText('Is the board stale?')).toBeVisible();
  expect(fetchMock).toHaveBeenCalledWith('/api/voice/transcribe', expect.objectContaining({ method: 'POST', headers: { 'Content-Type': 'audio/wav' } }));
});

const fakeRecording = () => ({ stop: vi.fn(async () => new Blob(['wav'])), cancel: vi.fn() });

function deferredTurn(reply = 'Late reply.') {
  let answer!: () => void;
  const speech: string[] = [];
  const signals: AbortSignal[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/voice/turns') {
      if (init?.signal) signals.push(init.signal);
      await new Promise<void>((resolve) => { answer = resolve; });
      return new Response(JSON.stringify({ sessionId: 's1', reply, sources: [] }));
    }
    if (String(input) === '/api/voice/speech') { speech.push((JSON.parse(String(init?.body)) as { text: string }).text); return new Response(new Blob(['RIFF'])); }
    return new Response('{}');
  });
  vi.stubGlobal('fetch', fetchMock);
  return { speech, signals, fetchMock, answer: () => answer() };
}

async function typeQuestion(text: string) {
  fireEvent.change(await screen.findByLabelText('Type a question'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
}

function setVisibility(state: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

test('a release and second press while the microphone is opening cancel the first stream', async () => {
  recorder.available = true;
  recorder.deferred = true;
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
  render(<App />);
  const talk = await screen.findByRole('button', { name: /Hold to talk/ });
  fireEvent.pointerDown(talk);
  await screen.findByText('Listening… release to send');
  fireEvent.pointerUp(talk);
  await screen.findByText('Hold the button while you speak.');
  fireEvent.pointerDown(talk);
  await screen.findByText('Listening… release to send');
  expect(recorder.pending).toHaveLength(2);
  const first = fakeRecording();
  const second = fakeRecording();
  await act(async () => { recorder.pending[0](first); recorder.pending[1](second); });
  expect(first.cancel).toHaveBeenCalled();
  expect(second.cancel).not.toHaveBeenCalled();
  fireEvent.pointerUp(talk);
  await waitFor(() => expect(second.cancel.mock.calls.length + second.stop.mock.calls.length).toBe(1));
});

test('leaving the page while thinking aborts the turn, ends the session and never speaks', async () => {
  const turn = deferredTurn();
  const view = render(<App />);
  await typeQuestion('status?');
  await waitFor(() => expect(turn.signals).toHaveLength(1));
  view.unmount();
  expect(turn.signals[0].aborted).toBe(true);
  await act(async () => { turn.answer(); });
  await new Promise((done) => setTimeout(done, 20));
  expect(turn.speech).toEqual([]);
  expect(FakeAudio.played).toEqual([]);
});

test('ends the server session when leaving after a conversation', async () => {
  localStorage.setItem('jarvis.voice.speak', 'false');
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input) === '/api/voice/turns' ? turn('Fine.') : new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
  const view = render(<App />);
  await typeQuestion('status?');
  await screen.findByText('Fine.');
  view.unmount();
  expect(fetchMock).toHaveBeenCalledWith('/api/voice/sessions/s1', expect.objectContaining({ method: 'DELETE', keepalive: true }));
});

test('hiding the page while thinking shows the reply but does not speak it', async () => {
  const turn = deferredTurn('Quiet reply.');
  render(<App />);
  await typeQuestion('status?');
  await waitFor(() => expect(turn.signals).toHaveLength(1));
  setVisibility('hidden');
  try {
    await act(async () => { turn.answer(); });
    expect(await screen.findByText('Quiet reply.')).toBeInTheDocument();
    expect(turn.speech).toEqual([]);
  } finally { setVisibility('visible'); }
});

test('starts a new conversation when the server has forgotten the old one', async () => {
  localStorage.setItem('jarvis.voice.speak', 'false');
  const bodies: { text: string; sessionId?: string }[] = [];
  let forgotten = false;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== '/api/voice/turns') return new Response('{}');
    const body = JSON.parse(String(init?.body)) as { text: string; sessionId?: string };
    bodies.push(body);
    if (forgotten && body.sessionId === 's1') return new Response(JSON.stringify({ error: 'Voice session not found; start a new conversation' }), { status: 404 });
    return new Response(JSON.stringify({ sessionId: forgotten ? 's2' : 's1', reply: `Answer to ${body.text}.`, sources: [] }));
  }));
  render(<App />);
  await typeQuestion('one');
  await screen.findByText('Answer to one.');
  forgotten = true;
  await typeQuestion('two');
  await screen.findByText('Answer to two.');
  await typeQuestion('three');
  await screen.findByText('Answer to three.');
  expect(bodies).toEqual([{ text: 'one' }, { text: 'two', sessionId: 's1' }, { text: 'two' }, { text: 'three', sessionId: 's2' }]);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('keyboard hold ends when focus leaves the button, and hiding the page stops recording', async () => {
  recorder.available = true;
  recorder.stop.mockResolvedValue(new Blob(['wav']));
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input) === '/api/voice/transcribe' ? new Response(JSON.stringify({ text: '' })) : new Response('{}')));
  render(<App />);
  const talk = await screen.findByRole('button', { name: /Hold to talk/ });
  talk.focus();
  fireEvent.keyDown(talk, { key: ' ' });
  await screen.findByText('Listening… release to send');
  await act(async () => { await Promise.resolve(); });
  fireEvent.blur(talk);
  await waitFor(() => expect(recorder.stop.mock.calls.length + recorder.cancel.mock.calls.length).toBe(1));

  fireEvent.keyDown(talk, { key: 'Enter' });
  await screen.findByText('Listening… release to send');
  await act(async () => { await Promise.resolve(); });
  setVisibility('hidden');
  try {
    await waitFor(() => expect(recorder.cancel.mock.calls.length + recorder.stop.mock.calls.length).toBe(2));
    expect(await screen.findByText('Hold to talk', { selector: 'p' })).toBeVisible();
  } finally { setVisibility('visible'); }
});

test('stops a recording that runs past the time limit', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    localStorage.setItem('jarvis.voice.speak', 'false');
    recorder.available = true;
    recorder.stop.mockResolvedValue(new Blob(['wav']));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input) === '/api/voice/transcribe' ? new Response(JSON.stringify({ text: 'long question' })) : turn('Done.')));
    render(<App />);
    fireEvent.pointerDown(await screen.findByRole('button', { name: /Hold to talk/ }));
    await screen.findByText('Listening… release to send');
    await act(async () => { await vi.advanceTimersByTimeAsync(55_000); });
    expect(recorder.stop).toHaveBeenCalled();
    expect(await screen.findByText('Done.')).toBeVisible();
  } finally { vi.useRealTimers(); }
});
