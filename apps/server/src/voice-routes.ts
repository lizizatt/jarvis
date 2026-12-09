import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { localSpeechEngine, scheduleSpeech, SpeechBusyError } from './speech.js';
import type { ServerConfig } from './types.js';
import { fetchSource, VoiceAssistant, VoiceError, type SourceSnapshot } from './voice.js';
import { decodeWav, encodeWav, resample, WavError } from './wav.js';

// 60 s of 48 kHz mono 16-bit PCM plus headers; clients should send 16 kHz mono.
const MAX_AUDIO_BYTES = 6 * 1024 * 1024;
const MAX_AUDIO_SECONDS = 60;
const MIN_AUDIO_SECONDS = 0.2;
const MAX_SPEECH_CHARS = 600;
const MAX_UTTERANCE_CHARS = 2_000;

export function registerVoiceRoutes(app: FastifyInstance, config: ServerConfig, jarvisState: () => unknown): VoiceAssistant {
  const speech = scheduleSpeech(config.voiceSpeech ?? localSpeechEngine({ cacheDir: join(config.dataDir, 'voice-models'),
    sttModel: 'onnx-community/whisper-base.en', ttsModel: 'onnx-community/Kokoro-82M-v1.0-ONNX', ttsVoice: config.voiceTtsVoice ?? 'bm_lewis', ttsSpeed: 0.95,
    conversionSpoolDir: config.voiceConversionDir }));
  const allState = async (): Promise<SourceSnapshot[]> => [
    { name: 'jarvis', ok: true, fetchedAt: new Date().toISOString(), data: jarvisState() },
    ...await Promise.all((config.voiceSources ?? []).map(fetchSource)),
  ];
  const state = async (names?: readonly string[]): Promise<SourceSnapshot[]> => {
    if (!names) return allState();
    const fetchedAt = new Date().toISOString();
    return Promise.all(names.map((name) => {
      const source = config.voiceSources?.find((s) => s.name === name);
      return source ? fetchSource(source) : { name, ok: false, fetchedAt, error: 'source is not configured' };
    }));
  };
  const assistant = new VoiceAssistant({ executable: config.agentExecutable, workDir: join(config.dataDir, 'voice'), profiles: config.voiceProfiles,
    model: config.voiceModel || undefined, maxLineBytes: config.maxJsonLineBytes, timeoutMs: config.voiceTimeoutMs ?? 90_000, state });

  void app.register(async (scope) => {
    scope.addContentTypeParser(['audio/wav', 'audio/wave', 'audio/x-wav'], { parseAs: 'buffer', bodyLimit: MAX_AUDIO_BYTES },
      (_request, body, done) => done(null, body));
    scope.post('/api/voice/transcribe', async (request, reply) => {
      if (!Buffer.isBuffer(request.body)) return reply.code(415).send({ error: 'Send audio/wav' });
      let samples: Float32Array;
      try {
        const audio = decodeWav(request.body);
        const seconds = audio.samples.length / audio.sampleRate;
        if (seconds > MAX_AUDIO_SECONDS) return reply.code(413).send({ error: `Audio is longer than ${MAX_AUDIO_SECONDS} seconds` });
        if (seconds < MIN_AUDIO_SECONDS) return reply.code(400).send({ error: 'Audio is too short' });
        samples = resample(audio, 16_000);
      } catch (error) {
        if (error instanceof WavError) return reply.code(400).send({ error: error.message });
        throw error;
      }
      try { return { text: await speech.transcribe(samples, clientGone(reply)) }; }
      catch (error) { return reply.code(503).send({ error: `Transcription failed: ${(error as Error).message}` }); }
    });
  });

  app.get('/api/voice/state', async () => state());
  app.post<{ Body: { sessionId?: unknown; text?: unknown; profile?: unknown } }>('/api/voice/turns', async (request, reply) => {
    const text = typeof request.body?.text === 'string' ? request.body.text.trim() : '';
    const sessionId = request.body?.sessionId;
    const profile = request.body?.profile ?? 'jarvis';
    if (!text) return reply.code(400).send({ error: 'text is required' });
    if (text.length > MAX_UTTERANCE_CHARS) return reply.code(400).send({ error: `text is longer than ${MAX_UTTERANCE_CHARS} characters` });
    if (sessionId !== undefined && sessionId !== null && typeof sessionId !== 'string') return reply.code(400).send({ error: 'sessionId must be a string' });
    if (typeof profile !== 'string') return reply.code(400).send({ error: 'profile must be a string' });
    try { return await assistant.turn(sessionId || undefined, text, profile); }
    catch (error) {
      if (error instanceof VoiceError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });
  app.delete<{ Params: { id: string } }>('/api/voice/sessions/:id', async (request, reply) =>
    reply.code(assistant.end(request.params.id) ? 204 : 404).send());
  app.post<{ Body: { text?: unknown } }>('/api/voice/speech', async (request, reply) => {
    const text = typeof request.body?.text === 'string' ? request.body.text.trim() : '';
    if (!text) return reply.code(400).send({ error: 'text is required' });
    if (text.length > MAX_SPEECH_CHARS) return reply.code(400).send({ error: `text is longer than ${MAX_SPEECH_CHARS} characters; send one sentence at a time` });
    let audio: Buffer;
    try { audio = encodeWav(await speech.synthesize(text, clientGone(reply))); }
    catch (error) {
      if (error instanceof SpeechBusyError) return reply.code(503).header('retry-after', '1').send({ error: error.message });
      return reply.code(503).send({ error: `Speech synthesis failed: ${(error as Error).message}` });
    }
    return reply.type('audio/wav').send(audio);
  });
  return assistant;
}

function clientGone(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once('close', () => { if (!reply.raw.writableFinished) controller.abort(new Error('Client disconnected')); });
  return controller.signal;
}
