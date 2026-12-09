import { chmod, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { convertVoice, scheduleSpeech, SpeechBusyError, type SpeechEngine } from '../src/speech.js';
import type { ServerConfig } from '../src/types.js';
import { fetchSource, NO_TOOLS_ARG, parseVoiceProfiles, parseVoiceSources, VOICE_INSTRUCTIONS, type VoiceSource } from '../src/voice.js';
import { decodeWav, encodeWav } from '../src/wav.js';

type App = Awaited<ReturnType<typeof createApp>>;
interface Turn { sessionId: string; reply: string; sources: { name: string; ok: boolean; error?: string }[] }

const acpAgent = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/acp-agent.mjs');
const apps: App[] = [];
const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const fakeSpeech: SpeechEngine = {
  transcribe: async (samples) => `heard ${samples.length} samples`,
  synthesize: async (text) => ({ samples: new Float32Array(text.length * 10).fill(0.25), sampleRate: 24_000 }),
};

describe('voice turns', () => {
  it('runs the assistant with every tool disabled in its own work directory', async () => {
    const env = await setup();
    const turn = await say(env.app, undefined, 'ENV');
    const agent = JSON.parse(turn.reply) as { args: string[]; cwd: string; tmpdir: string };
    expect(agent.args).toEqual(expect.arrayContaining(['--acp', '--disable-builtin-mcps', '--disallow-temp-dir', NO_TOOLS_ARG, '--model', 'test-model']));
    expect(agent.args).not.toContain('--allow-all');
    expect(agent.cwd).toBe(join(env.dataDir, 'voice'));
    expect(agent.tmpdir).toBe(join(env.dataDir, 'voice/.tmp'));
    expect((await stat(agent.tmpdir)).mode & 0o777).toBe(0o700);
  });

  it('denies any tool the CLI still tries to use', async () => {
    const env = await setup();
    const turn = await say(env.app, undefined, 'SHELL ls /\nREAD /etc/hostname');
    expect(turn.reply).toBe('perm tool-1 cancelled\nperm tool-2 cancelled');
  });

  it('sends instructions once, a fresh state snapshot every turn, and keeps the CLI session', async () => {
    const vessel = await jsonServer(() => ({ vessel: { headingDeg: 270, speedKnots: 2.4 } }));
    const env = await setup([{ name: 'device', url: vessel }, { name: 'down', url: 'http://127.0.0.1:9/state' }]);
    const first = await say(env.app, undefined, 'PROMPT\nSESSION');
    expect(first.reply).toContain(VOICE_INSTRUCTIONS);
    expect(first.reply).toContain('"name":"device","ok":true');
    expect(first.reply).toContain('"headingDeg":270');
    expect(first.reply).toContain('"name":"jarvis","ok":true');
    expect(first.reply).toMatch(/The user said:\nPROMPT\nSESSION/);
    expect(first.sources.map((source) => [source.name, source.ok])).toEqual([['jarvis', true], ['device', true], ['down', false]]);
    expect(first.sources[2].error).toBeTruthy();

    const second = await say(env.app, first.sessionId, 'PROMPT\nSESSION');
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.reply).not.toContain(VOICE_INSTRUCTIONS);
    expect(second.reply).toContain('"headingDeg":270');
    const cliSession = (reply: string) => /session (\S+)$/.exec(reply)?.[1];
    expect(cliSession(second.reply)).toBe(cliSession(first.reply));

    expect((await env.app.inject({ method: 'DELETE', url: `/api/voice/sessions/${first.sessionId}` })).statusCode).toBe(204);
    const ended = await env.app.inject({ method: 'POST', url: '/api/voice/turns', payload: { sessionId: first.sessionId, text: 'SAY hi' } });
    expect(ended.statusCode).toBe(404);
  });

  it('lists registered repositories and their latest task in the jarvis source', async () => {
    const env = await setup();
    const state = (await env.app.inject({ method: 'GET', url: '/api/voice/state' })).json() as { name: string; data: unknown }[];
    expect(state[0]).toMatchObject({ name: 'jarvis', ok: true, data: { repositories: [], quickChats: [] } });
  });

  it('drops the CLI tool notices and rejects a second turn while the first is answering', async () => {
    const env = await setup();
    const first = await say(env.app, undefined, 'SAY Info: Disabled tools: bash\nSAY Heading two seven zero.');
    expect(first.reply).toBe('Heading two seven zero.');
    const slow = env.app.inject({ method: 'POST', url: '/api/voice/turns', payload: { sessionId: first.sessionId, text: 'SLOW 500\nSAY done' } });
    await new Promise((done) => setTimeout(done, 100));
    const busy = await env.app.inject({ method: 'POST', url: '/api/voice/turns', payload: { sessionId: first.sessionId, text: 'SAY again' } });
    expect(busy.statusCode).toBe(409);
    expect(((await slow).json() as Turn).reply).toBe('done');
  });

  it('times out a hung answer and reports a crashed assistant', async () => {
    const env = await setup([], { voiceTimeoutMs: 300 });
    const hung = await env.app.inject({ method: 'POST', url: '/api/voice/turns', payload: { text: 'HANG' } });
    expect(hung.statusCode).toBe(504);
    const crashed = await env.app.inject({ method: 'POST', url: '/api/voice/turns', payload: { text: 'CRASH' } });
    expect(crashed.statusCode).toBe(502);
  });

  it('evicts the least recently used idle session instead of refusing new conversations', async () => {
    const env = await setup();
    const ids: string[] = [];
    for (let index = 0; index < 50; index++) ids.push((await say(env.app, undefined, 'SAY hi')).sessionId);
    await say(env.app, ids[0], 'SAY still here');
    const newest = await say(env.app, undefined, 'SAY new');
    expect(ids).not.toContain(newest.sessionId);
    const evicted = await env.app.inject({ method: 'POST', url: '/api/voice/turns', payload: { sessionId: ids[1], text: 'SAY hi' } });
    expect(evicted.statusCode).toBe(404);
    await say(env.app, ids[0], 'SAY kept');
  });

  it('reports shutdown during a turn as unavailable', async () => {
    const env = await setup();
    const pending = env.app.inject({ method: 'POST', url: '/api/voice/turns', payload: { text: 'HANG' } });
    await new Promise((done) => setTimeout(done, 200));
    await env.app.close();
    apps.splice(apps.indexOf(env.app), 1);
    const response = await pending;
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'Jarvis is shutting down' });
  });

  it('validates turn requests', async () => {
    const env = await setup();
    const post = (payload: unknown) => env.app.inject({ method: 'POST', url: '/api/voice/turns', payload: payload as Record<string, unknown> });
    expect((await post({ text: '  ' })).statusCode).toBe(400);
    expect((await post({ text: 'x'.repeat(2_001) })).statusCode).toBe(400);
    expect((await post({ text: 'SAY hi', sessionId: 7 })).statusCode).toBe(400);
    expect((await post({ text: 'SAY hi', sessionId: 'missing' })).statusCode).toBe(404);
    expect((await post({ text: 'SAY hi', profile: 'nope' })).statusCode).toBe(400);
    expect((await post({ text: 'SAY hi', profile: 3 })).statusCode).toBe(400);
    expect((await post({ text: 'SAY hi', profile: 'toString' })).statusCode).toBe(400);
  });

  it('gives a configured profile its own instructions and only its sources, and pins it to the session', async () => {
    const device = await jsonServer(() => ({ device: { headingDeg: 90 } }));
    const profiles = { kiosk: { instructions: 'KIOSK RULES', sources: ['device'] } };
    const env = await setup([{ name: 'device', url: device }, { name: 'other', url: device }], { voiceProfiles: profiles });
    const response = await env.app.inject({ method: 'POST', url: '/api/voice/turns', payload: { text: 'PROMPT', profile: 'kiosk' } });
    const first = response.json() as Turn;
    expect(first.reply).toContain('KIOSK RULES');
    expect(first.reply).not.toContain(VOICE_INSTRUCTIONS);
    expect(first.reply).toContain('"headingDeg":90');
    expect(first.sources.map((source) => source.name)).toEqual(['device']);
    const switched = await env.app.inject({ method: 'POST', url: '/api/voice/turns', payload: { sessionId: first.sessionId, text: 'SAY hi' } });
    expect(switched.statusCode).toBe(400);

    const unconfigured = await setup([], { voiceProfiles: profiles });
    const missing = (await unconfigured.app.inject({ method: 'POST', url: '/api/voice/turns', payload: { text: 'SAY hi', profile: 'kiosk' } })).json() as Turn;
    expect(missing.sources).toEqual([expect.objectContaining({ name: 'device', ok: false, error: 'source is not configured' })]);
  });

  it('parses a profiles file and rejects bad profiles', () => {
    expect(parseVoiceProfiles(undefined)).toEqual({});
    expect(parseVoiceProfiles('{"kiosk":{"instructions":["a","b"],"sources":["device"]}}')).toEqual({
      kiosk: { instructions: 'a\nb', sources: ['device'] },
    });
    expect(() => parseVoiceProfiles('[]')).toThrow('JSON object');
    expect(() => parseVoiceProfiles('{"jarvis":{"instructions":"x"}}')).toThrow('not allowed');
    expect(() => parseVoiceProfiles('{"bad name":{"instructions":"x"}}')).toThrow('not allowed');
    expect(() => parseVoiceProfiles('{"kiosk":{}}')).toThrow('needs instructions');
    expect(() => parseVoiceProfiles('{"kiosk":{"instructions":"x","sources":"device"}}')).toThrow('list of names');
  });
});

describe('voice speech', () => {
  it('accepts a minute of 48 kHz mono audio but only on the transcribe route', async () => {
    const env = await setup();
    const wav = encodeWav({ samples: new Float32Array(48_000 * 59), sampleRate: 48_000 });
    const transcribed = await env.app.inject({ method: 'POST', url: '/api/voice/transcribe', headers: { 'content-type': 'audio/wav' }, payload: wav });
    expect(transcribed.json()).toEqual({ text: `heard ${16_000 * 59} samples` });
    const elsewhere = await env.app.inject({ method: 'POST', url: '/api/voice/turns', headers: { 'content-type': 'audio/wav' }, payload: Buffer.alloc(3 * 1024 * 1024) });
    expect(elsewhere.statusCode).toBe(415);
  });

  it('transcribes WAV audio resampled to 16 kHz', async () => {
    const env = await setup();
    const wav = encodeWav({ samples: new Float32Array(48_000), sampleRate: 48_000 });
    const response = await env.app.inject({ method: 'POST', url: '/api/voice/transcribe', headers: { 'content-type': 'audio/wav' }, payload: wav });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ text: 'heard 16000 samples' });
  });

  it('rejects audio that is not WAV, too short, too long or not audio at all', async () => {
    const env = await setup();
    const post = (payload: Buffer | string, type = 'audio/wav') => env.app.inject({ method: 'POST', url: '/api/voice/transcribe', headers: { 'content-type': type }, payload });
    expect((await post(Buffer.from('not a wav file'))).statusCode).toBe(400);
    expect((await post(encodeWav({ samples: new Float32Array(100), sampleRate: 16_000 }))).statusCode).toBe(400);
    expect((await post(encodeWav({ samples: new Float32Array(16_000 * 61), sampleRate: 16_000 }))).statusCode).toBe(413);
    expect((await post(JSON.stringify({ text: 'hi' }), 'application/json')).statusCode).toBe(415);
  });

  it('synthesizes one sentence to WAV and rejects long text', async () => {
    const env = await setup();
    const response = await env.app.inject({ method: 'POST', url: '/api/voice/speech', payload: { text: 'Hello there.' } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('audio/wav');
    const audio = decodeWav(response.rawPayload);
    expect(audio.sampleRate).toBe(24_000);
    expect(audio.samples.length).toBe(120);
    expect((await env.app.inject({ method: 'POST', url: '/api/voice/speech', payload: { text: 'x'.repeat(601) } })).statusCode).toBe(400);
  });

  it('reports engine failures as unavailable', async () => {
    const broken: SpeechEngine = { transcribe: async () => { throw new Error('model download failed'); }, synthesize: async () => { throw new Error('no voice'); } };
    const env = await setup([], { voiceSpeech: broken });
    const wav = encodeWav({ samples: new Float32Array(16_000), sampleRate: 16_000 });
    const transcribed = await env.app.inject({ method: 'POST', url: '/api/voice/transcribe', headers: { 'content-type': 'audio/wav' }, payload: wav });
    expect(transcribed.statusCode).toBe(503);
    expect(transcribed.json()).toEqual({ error: 'Transcription failed: model download failed' });
    expect((await env.app.inject({ method: 'POST', url: '/api/voice/speech', payload: { text: 'Hi.' } })).statusCode).toBe(503);
  });
});

describe('voice sources', () => {
  it('parses name=url pairs and rejects other schemes', () => {
    expect(parseVoiceSources(undefined)).toEqual([]);
    expect(parseVoiceSources(' device=http://127.0.0.1:8500/state , x=https://h/s ')).toEqual([
      { name: 'device', url: 'http://127.0.0.1:8500/state' }, { name: 'x', url: 'https://h/s' }]);
    expect(() => parseVoiceSources('device')).toThrow('name=url');
    expect(() => parseVoiceSources('device=file:///etc/passwd')).toThrow('http or https');
  });

  it('reports an oversized source as unavailable', async () => {
    const big = await jsonServer(() => ({ blob: 'x'.repeat(40_000) }));
    const env = await setup([{ name: 'big', url: big }]);
    const state = (await env.app.inject({ method: 'GET', url: '/api/voice/state' })).json() as { name: string; ok: boolean; error?: string; data?: unknown }[];
    expect(state[1]).toMatchObject({ name: 'big', ok: false, error: 'response exceeds 32768 bytes' });
    expect(state[1].data).toBeUndefined();
  });

  it('stops reading a streamed source once it passes the limit and refuses redirects', async () => {
    let written = 0;
    let closed = false;
    const server = createServer((request, response) => {
      if (request.url === '/redirect') { response.writeHead(302, { location: '/small' }); response.end(); return; }
      if (request.url === '/small') { response.end('{"followed":true}'); return; }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.on('close', () => { closed = true; });
      const timer = setInterval(() => {
        if (closed) { clearInterval(timer); return; }
        response.write(Buffer.alloc(16 * 1024, 32));
        written += 16 * 1024;
      }, 5);
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const streamed = await fetchSource({ name: 'stream', url: `${base}/stream` });
    expect(streamed).toMatchObject({ ok: false, error: 'response exceeds 32768 bytes' });
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(written).toBeLessThan(1024 * 1024);
    const redirected = await fetchSource({ name: 'redirect', url: `${base}/redirect` });
    expect(redirected.ok).toBe(false);
  });

  it('reports a source that does not answer in time', async () => {
    const server = createServer(() => undefined);
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const result = await fetchSource({ name: 'slow', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
    server.closeAllConnections();
    expect(result).toMatchObject({ ok: false, error: 'no response within 2000 ms' });
  });
});

describe('voice conversion spool', () => {
  async function spool() {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'jarvis-spool-')));
    roots.push(dir);
    return dir;
  }
  async function waitForJob(dir: string): Promise<string> {
    for (;;) {
      const job = (await readdir(dir)).find((name) => name.endsWith('.dry.wav'));
      if (job) return join(dir, job.slice(0, -'.dry.wav'.length));
      await new Promise((done) => setTimeout(done, 10));
    }
  }

  it('hands the audio to the converter and returns its output, cleaning up the spool', async () => {
    const dir = await spool();
    const converted = convertVoice(dir, { samples: new Float32Array(100).fill(0.5), sampleRate: 24_000 });
    const base = await waitForJob(dir);
    expect(decodeWav(await readFile(`${base}.dry.wav`)).samples.length).toBe(100);
    await writeFile(`${base}.wav`, encodeWav({ samples: new Float32Array(40), sampleRate: 40_000 }));
    expect((await converted).sampleRate).toBe(40_000);
    expect(await readdir(dir)).toEqual([]);
  });

  it('reports converter errors and timeouts', async () => {
    const dir = await spool();
    const failed = convertVoice(dir, { samples: new Float32Array(10), sampleRate: 24_000 });
    await writeFile(`${await waitForJob(dir)}.error`, 'CUDA out of memory\n');
    await expect(failed).rejects.toThrow('Voice conversion failed: CUDA out of memory');
    await expect(convertVoice(dir, { samples: new Float32Array(10), sampleRate: 24_000 }, 100)).rejects.toThrow('timed out');
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('speech scheduler', () => {
  function gatedEngine() {
    const started: string[] = [];
    const gates: (() => void)[] = [];
    const gate = (label: string) => new Promise<void>((resolve) => { started.push(label); gates.push(resolve); });
    const engine: SpeechEngine = {
      transcribe: async () => { await gate('transcribe'); return 'text'; },
      synthesize: async (text) => { await gate(text); return { samples: new Float32Array(1), sampleRate: 24_000 }; },
    };
    return { engine, started, release: () => gates.shift()?.() };
  }

  it('runs one job at a time, lets transcription jump queued syntheses and caps the synthesis queue', async () => {
    const { engine, started, release } = gatedEngine();
    const speech = scheduleSpeech(engine, 2);
    const first = speech.synthesize('one');
    const second = speech.synthesize('two');
    const third = speech.synthesize('three');
    await expect(speech.synthesize('four')).rejects.toBeInstanceOf(SpeechBusyError);
    const heard = speech.transcribe(new Float32Array(1));
    await vi.waitFor(() => expect(started).toEqual(['one']));
    release();
    await first;
    await vi.waitFor(() => expect(started).toEqual(['one', 'transcribe']));
    release();
    expect(await heard).toBe('text');
    await vi.waitFor(() => expect(started).toEqual(['one', 'transcribe', 'two']));
    release();
    await second;
    await vi.waitFor(() => expect(started).toHaveLength(4));
    release();
    await third;
  });

  it('drops queued work whose client went away', async () => {
    const { engine, started, release } = gatedEngine();
    const speech = scheduleSpeech(engine);
    const first = speech.synthesize('one');
    const controller = new AbortController();
    const abandoned = speech.synthesize('two', controller.signal);
    const kept = speech.synthesize('three');
    controller.abort(new Error('Client disconnected'));
    await vi.waitFor(() => expect(started).toEqual(['one']));
    release();
    await first;
    await expect(abandoned).rejects.toThrow('Client disconnected');
    await vi.waitFor(() => expect(started).toEqual(['one', 'three']));
    release();
    await kept;
  });
});

async function setup(voiceSources: VoiceSource[] = [], overrides: Partial<ServerConfig> = {}) {
  await chmod(acpAgent, 0o755);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'jarvis-voice-')));
  roots.push(root);
  const dataDir = join(root, 'data');
  const config: ServerConfig = { dataDir, host: '127.0.0.1', port: 0, agentExecutable: acpAgent, editorExecutable: 'code',
    agentBackend: 'worker', policy: 'TEST POLICY', maxJsonLineBytes: 1024 * 1024, maxStderrChunkBytes: 64 * 1024,
    voiceSources, voiceModel: 'test-model', voiceSpeech: fakeSpeech, ...overrides };
  const app = await createApp(config);
  apps.push(app);
  return { app, dataDir };
}

async function say(app: App, sessionId: string | undefined, text: string): Promise<Turn> {
  const response = await app.inject({ method: 'POST', url: '/api/voice/turns', payload: { sessionId, text } });
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as Turn;
}

async function jsonServer(body: () => unknown): Promise<string> {
  const server = createServer((_request, response) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(body())); });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/state`;
}
