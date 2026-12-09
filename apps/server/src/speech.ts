import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeWav, encodeWav, type PcmAudio } from './wav.js';

export interface SpeechEngine {
  transcribe(samples16k: Float32Array): Promise<string>;
  synthesize(text: string): Promise<PcmAudio>;
}

export interface LocalSpeechOptions {
  cacheDir: string;
  sttModel: string;
  ttsModel: string;
  ttsVoice: string;
  ttsSpeed: number;
  conversionSpoolDir?: string;
}

type Transcriber = (audio: Float32Array, options?: Record<string, unknown>) => Promise<{ text: string } | { text: string }[]>;
interface Synthesizer { generate(text: string, options: { voice: string; speed: number }): Promise<{ audio: Float32Array; sampling_rate: number }> }

// Models download on first use. Callers must serialize inference; see scheduleSpeech.
export function localSpeechEngine(options: LocalSpeechOptions): SpeechEngine {
  let transcriber: Promise<Transcriber> | undefined;
  let synthesizer: Promise<Synthesizer> | undefined;
  const loadTranscriber = () => transcriber ??= (async () => {
    const { env, pipeline } = await import('@huggingface/transformers');
    env.cacheDir = options.cacheDir;
    return await pipeline('automatic-speech-recognition', options.sttModel, { dtype: 'q8', device: 'cpu' }) as unknown as Transcriber;
  })().catch((error: unknown) => { transcriber = undefined; throw error; });
  const loadSynthesizer = () => synthesizer ??= (async () => {
    const { env } = await import('@huggingface/transformers');
    env.cacheDir = options.cacheDir;
    const { KokoroTTS } = await import('kokoro-js');
    return await KokoroTTS.from_pretrained(options.ttsModel, { dtype: 'q8', device: 'cpu' }) as unknown as Synthesizer;
  })().catch((error: unknown) => { synthesizer = undefined; throw error; });

  return {
    transcribe: async (samples) => {
      const result = await (await loadTranscriber())(samples, { chunk_length_s: 30, stride_length_s: 5 });
      return (Array.isArray(result) ? result.map((part) => part.text).join(' ') : result.text).trim();
    },
    synthesize: async (text) => {
      const audio = await (await loadSynthesizer()).generate(text, { voice: options.ttsVoice, speed: options.ttsSpeed });
      const speech = { samples: audio.audio, sampleRate: audio.sampling_rate };
      return options.conversionSpoolDir ? convertVoice(options.conversionSpoolDir, speech) : speech;
    },
  };
}

const CONVERSION_TIMEOUT_MS = 60_000;

// Hands <id>.dry.wav to an external voice converter watching the spool and waits for <id>.wav or <id>.error.
export async function convertVoice(spoolDir: string, speech: PcmAudio, timeoutMs = CONVERSION_TIMEOUT_MS): Promise<PcmAudio> {
  const base = join(spoolDir, randomUUID());
  await writeFile(`${base}.dry.wav.part`, encodeWav(speech));
  await rename(`${base}.dry.wav.part`, `${base}.dry.wav`);
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const converted = await readFile(`${base}.wav`).catch(() => undefined);
      if (converted) return decodeWav(converted);
      const failure = await readFile(`${base}.error`, 'utf8').catch(() => undefined);
      if (failure !== undefined) throw new Error(`Voice conversion failed: ${failure.trim()}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('Voice conversion timed out; is the converter running?');
  } finally {
    await Promise.all(['.dry.wav', '.wav', '.error'].map((suffix) => rm(`${base}${suffix}`, { force: true })));
  }
}

export class SpeechBusyError extends Error {}

export interface SpeechScheduler {
  transcribe(samples16k: Float32Array, signal?: AbortSignal): Promise<string>;
  synthesize(text: string, signal?: AbortSignal): Promise<PcmAudio>;
}

interface Job { transcription: boolean; signal?: AbortSignal; run(): Promise<unknown>; resolve(value: unknown): void; reject(error: unknown): void }

// Runs one job at a time because ONNX Runtime already uses every core. Transcription jumps queued
// syntheses so push-to-talk stays responsive; jobs whose client left are dropped before they start.
export function scheduleSpeech(engine: SpeechEngine, maxQueuedSyntheses = 4): SpeechScheduler {
  const queue: Job[] = [];
  let running = false;
  const pump = () => {
    if (running) return;
    const index = queue.findIndex((job) => job.transcription);
    const [job] = queue.splice(index >= 0 ? index : 0, 1);
    if (!job) return;
    if (job.signal?.aborted) { job.reject(job.signal.reason); pump(); return; }
    running = true;
    job.run().then(job.resolve, job.reject).finally(() => { running = false; pump(); });
  };
  const enqueue = <T>(transcription: boolean, run: () => Promise<T>, signal?: AbortSignal) => new Promise<T>((resolve, reject) => {
    queue.push({ transcription, signal, run, resolve: resolve as (value: unknown) => void, reject });
    pump();
  });
  return {
    transcribe: (samples, signal) => enqueue(true, () => engine.transcribe(samples), signal),
    synthesize: (text, signal) => {
      if (queue.filter((job) => !job.transcription).length >= maxQueuedSyntheses) return Promise.reject(new SpeechBusyError('Speech is busy; try again'));
      return enqueue(false, () => engine.synthesize(text), signal);
    },
  };
}
