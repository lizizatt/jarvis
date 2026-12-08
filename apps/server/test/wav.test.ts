import { describe, expect, it } from 'vitest';
import { decodeWav, encodeWav, resample, WavError } from '../src/wav.js';

function wav(format: number, channels: number, bits: number, sampleRate: number, data: Buffer, extraChunk = false): Buffer {
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0, 'ascii');
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(format, 8);
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate * channels * bits / 8, 16);
  fmt.writeUInt16LE(channels * bits / 8, 20);
  fmt.writeUInt16LE(bits, 22);
  const list = extraChunk ? Buffer.concat([Buffer.from('LIST'), Buffer.from([3, 0, 0, 0]), Buffer.from('abc\0')]) : Buffer.alloc(0);
  const header = Buffer.alloc(8);
  header.write('data', 0, 'ascii');
  header.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from('WAVE'), fmt, list, header, data]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

describe('wav', () => {
  it('round-trips 16-bit mono audio', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const decoded = decodeWav(encodeWav({ samples, sampleRate: 16_000 }));
    expect(decoded.sampleRate).toBe(16_000);
    expect([...decoded.samples].map((value) => Number(value.toFixed(3)))).toEqual([0, 0.5, -0.5, 1, -1]);
  });

  it('downmixes stereo float audio and skips unknown chunks, including odd-sized ones', () => {
    const data = Buffer.alloc(16);
    [0.2, 0.4, -1, 0].forEach((value, index) => data.writeFloatLE(value, index * 4));
    const decoded = decodeWav(wav(3, 2, 32, 48_000, data, true));
    expect(decoded.sampleRate).toBe(48_000);
    expect([...decoded.samples].map((value) => Number(value.toFixed(3)))).toEqual([0.3, -0.5]);
  });

  it('rejects unsupported encodings and malformed files', () => {
    expect(() => decodeWav(Buffer.from('RIFF0000WAVE'))).toThrow('no data chunk');
    expect(() => decodeWav(wav(1, 1, 8, 16_000, Buffer.alloc(4)))).toThrow(WavError);
    expect(() => decodeWav(wav(1, 0, 16, 16_000, Buffer.alloc(4)))).toThrow('channel count');
    const header = wav(1, 1, 16, 16_000, Buffer.alloc(0));
    expect(() => decodeWav(header.subarray(0, 12 + 8 + 10))).toThrow('Malformed WAV format chunk');
    const extensible = Buffer.from(header);
    extensible.writeUInt16LE(0xfffe, 20);
    expect(() => decodeWav(extensible)).toThrow('Malformed WAV format chunk');
  });

  it('low-pass filters before downsampling so tones above the new Nyquist rate do not alias', () => {
    const tone = (hz: number) => Float32Array.from({ length: 48_000 }, (_, index) => Math.sin(2 * Math.PI * hz * index / 48_000));
    const peak = (samples: Float32Array) => Math.max(...samples.subarray(200, samples.length - 200).map(Math.abs));
    expect(peak(resample({ samples: tone(1_000), sampleRate: 48_000 }, 16_000))).toBeGreaterThan(0.95);
    expect(peak(resample({ samples: tone(10_000), sampleRate: 48_000 }, 16_000))).toBeLessThan(0.05);
    expect(peak(resample({ samples: tone(14_000), sampleRate: 48_000 }, 16_000))).toBeLessThan(0.05);
    expect(resample({ samples: new Float32Array(441).fill(0.5), sampleRate: 44_100 }, 16_000).every((value) => Math.abs(value - 0.5) < 1e-6)).toBe(true);
  });

  it('upsamples by linear interpolation and passes matching rates through', () => {
    expect([...resample({ samples: new Float32Array([0, 1]), sampleRate: 8_000 }, 16_000)]).toEqual([0, 0.5, 1, 1]);
    const same = new Float32Array([1, 2]);
    expect(resample({ samples: same, sampleRate: 16_000 }, 16_000)).toBe(same);
  });
});
