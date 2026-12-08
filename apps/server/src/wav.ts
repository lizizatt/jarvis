export interface PcmAudio { samples: Float32Array; sampleRate: number }

export class WavError extends Error {
  readonly statusCode = 400;
}

// Accepts PCM 16-bit or IEEE float 32-bit WAV and downmixes to mono.
export function decodeWav(buffer: Buffer): PcmAudio {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new WavError('Audio must be a WAV file');
  }
  let format: { code: number; channels: number; sampleRate: number; bits: number } | undefined;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = Math.min(start + size, buffer.length);
    if (id === 'fmt ') {
      if (end - start < 16) throw new WavError('Malformed WAV format chunk');
      let code = buffer.readUInt16LE(start);
      if (code === 0xfffe) {
        if (end - start < 26) throw new WavError('Malformed WAV format chunk');
        code = buffer.readUInt16LE(start + 24);
      }
      format = { code, channels: buffer.readUInt16LE(start + 2), sampleRate: buffer.readUInt32LE(start + 4), bits: buffer.readUInt16LE(start + 14) };
    } else if (id === 'data') {
      if (!format) throw new WavError('WAV data chunk precedes its format chunk');
      return { samples: readSamples(buffer.subarray(start, end), format), sampleRate: format.sampleRate };
    }
    offset = start + size + (size % 2);
  }
  throw new WavError('WAV file has no data chunk');
}

function readSamples(data: Buffer, format: { code: number; channels: number; sampleRate: number; bits: number }): Float32Array {
  const pcm16 = format.code === 1 && format.bits === 16;
  const float32 = format.code === 3 && format.bits === 32;
  if (!pcm16 && !float32) throw new WavError('WAV must be 16-bit PCM or 32-bit float');
  if (format.channels < 1 || format.sampleRate < 8_000 || format.sampleRate > 192_000) throw new WavError('Unsupported WAV channel count or sample rate');
  const width = format.bits / 8;
  const frames = Math.floor(data.length / (width * format.channels));
  const samples = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0;
    for (let channel = 0; channel < format.channels; channel++) {
      const at = (frame * format.channels + channel) * width;
      sum += pcm16 ? data.readInt16LE(at) / 32768 : data.readFloatLE(at);
    }
    samples[frame] = sum / format.channels;
  }
  return samples;
}

export function encodeWav(audio: PcmAudio): Buffer {
  const buffer = Buffer.alloc(44 + audio.samples.length * 2);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + audio.samples.length * 2, 4);
  buffer.write('WAVEfmt ', 8, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(audio.sampleRate, 24);
  buffer.writeUInt32LE(audio.sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(audio.samples.length * 2, 40);
  audio.samples.forEach((sample, index) => {
    const clamped = Math.max(-1, Math.min(1, sample));
    buffer.writeInt16LE(Math.round(clamped < 0 ? clamped * 32768 : clamped * 32767), 44 + index * 2);
  });
  return buffer;
}

// Downsampling uses a Hann-windowed sinc low-pass at 90% of the new Nyquist rate to prevent aliasing.
export function resample(audio: PcmAudio, sampleRate: number): Float32Array {
  if (audio.sampleRate === sampleRate) return audio.samples;
  const ratio = audio.sampleRate / sampleRate;
  const source = audio.samples;
  const output = new Float32Array(Math.floor(source.length / ratio));
  const cutoff = 0.45 / ratio;
  const halfWidth = Math.ceil(8 * ratio);
  for (let index = 0; index < output.length; index++) {
    const position = index * ratio;
    if (ratio > 1) {
      const center = Math.floor(position);
      let sum = 0;
      let weights = 0;
      for (let at = Math.max(0, center - halfWidth); at <= Math.min(source.length - 1, center + halfWidth); at++) {
        const offset = at - position;
        if (Math.abs(offset) >= halfWidth) continue;
        const sinc = offset === 0 ? 1 : Math.sin(2 * Math.PI * cutoff * offset) / (2 * Math.PI * cutoff * offset);
        const weight = sinc * (0.5 + 0.5 * Math.cos(Math.PI * offset / halfWidth));
        sum += source[at] * weight;
        weights += weight;
      }
      output[index] = sum / weights;
      continue;
    }
    const left = Math.floor(position);
    const right = Math.min(left + 1, source.length - 1);
    output[index] = source[left] + (source[right] - source[left]) * (position - left);
  }
  return output;
}
