import { encodeWav } from './recorder';
import { Speaker, splitSentences } from './speaker';

class FakeAudio {
  static played: string[] = [];
  src = '';
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  pause = vi.fn();
  play() {
    FakeAudio.played.push(this.src);
    if (!this.src.startsWith('data:')) queueMicrotask(() => this.onended?.());
    return Promise.resolve();
  }
}

const { createObjectURL, revokeObjectURL } = URL;

beforeEach(() => {
  FakeAudio.played = [];
  let next = 0;
  vi.stubGlobal('Audio', FakeAudio);
  URL.createObjectURL = () => `blob:${++next}`;
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => { vi.unstubAllGlobals(); Object.assign(URL, { createObjectURL, revokeObjectURL }); });

test('splits replies into sentences and breaks overlong ones at spaces', () => {
  expect(splitSentences('Heading two seven zero. Speed 2.4 knots!\nAll clear?  ')).toEqual(['Heading two seven zero.', 'Speed 2.4 knots!', 'All clear?']);
  const long = `${'word '.repeat(150)}end.`;
  const pieces = splitSentences(long);
  expect(pieces.length).toBe(2);
  expect(pieces.every((piece) => piece.length <= 600)).toBe(true);
  expect(pieces.join(' ')).toBe(long.trim());
});

test('fetches the next sentence while the current one plays, in order', async () => {
  const requested: string[] = [];
  const speaker = new Speaker(async (text) => { requested.push(text); return new Blob([text]); });
  await speaker.speak('One. Two. Three.');
  expect(requested).toEqual(['One.', 'Two.', 'Three.']);
  expect(FakeAudio.played).toEqual(['blob:1', 'blob:2', 'blob:3']);
});

test('stop ends playback and skips the remaining sentences', async () => {
  let release!: (blob: Blob) => void;
  const speaker = new Speaker((text) => text === 'Two.' ? new Promise((resolve) => { release = resolve; }) : Promise.resolve(new Blob([text])));
  const speaking = speaker.speak('One. Two. Three.');
  await vi.waitFor(() => expect(FakeAudio.played).toHaveLength(1));
  speaker.stop();
  release(new Blob(['Two.']));
  await speaking;
  expect(FakeAudio.played).toHaveLength(1);
});

test('keeps abbreviations, initials and lowercase continuations in one sentence', () => {
  expect(splitSentences('Mr. Smith is at St. Helena, approx. 5 nm away.')).toEqual(['Mr. Smith is at St. Helena, approx. 5 nm away.']);
  expect(splitSentences('The U.S. Coast Guard replied. All clear.')).toEqual(['The U.S. Coast Guard replied.', 'All clear.']);
  expect(splitSentences('Wind is 12 knots e.g. from the west. Gusts to 20.')).toEqual(['Wind is 12 knots e.g. from the west.', 'Gusts to 20.']);
});

test('stop during playback ends speak and aborts the prefetched sentence', async () => {
  const signals: AbortSignal[] = [];
  const silent = vi.spyOn(FakeAudio.prototype, 'play').mockImplementation(function (this: FakeAudio) { FakeAudio.played.push(this.src); return Promise.resolve(); });
  const speaker = new Speaker(async (text, signal) => { signals.push(signal); return new Blob([text]); });
  const speaking = speaker.speak('One. Two. Three.');
  await vi.waitFor(() => expect(FakeAudio.played).toHaveLength(1));
  speaker.stop();
  await speaking;
  expect(signals).toHaveLength(2);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  silent.mockRestore();
});

test('a sentence that fails after stop does not reject', async () => {
  let reject!: (error: Error) => void;
  const speaker = new Speaker(() => new Promise((_, fail) => { reject = fail; }));
  const speaking = speaker.speak('One. Two.');
  speaker.stop();
  reject(new Error('503 synth busy'));
  await expect(speaking).resolves.toBeUndefined();
  await expect(new Speaker(async () => { throw new Error('boom'); }).speak('One.')).rejects.toThrow('boom');
});

test('encodes 16-bit mono WAV', async () => {
  const blob = encodeWav(new Float32Array([0, 1, -1]), 16_000);
  const view = new DataView(await new Promise<ArrayBuffer>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.readAsArrayBuffer(blob);
  }));
  const text = (offset: number) => String.fromCharCode(...new Uint8Array(view.buffer, offset, 4));
  expect([text(0), text(8), text(12), text(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
  expect(blob.type).toBe('audio/wav');
  expect(view.getUint32(24, true)).toBe(16_000);
  expect(view.getUint32(40, true)).toBe(6);
  expect([view.getInt16(44, true), view.getInt16(46, true), view.getInt16(48, true)]).toEqual([0, 32767, -32768]);
});
