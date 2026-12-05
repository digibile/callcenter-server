/** G.711 mu-law <-> mono PCM16 WAV conversion for Asterisk's 8 kHz ulaw media. */
const SAMPLE_RATE = 8000;
const MAX_WAV_BYTES = 25 * 1024 * 1024;

export function decodeUlawByte(value: number): number {
  const u = (~value) & 0xff;
  let sample = ((u & 0x0f) << 3) + 0x84;
  sample <<= (u & 0x70) >> 4;
  return (u & 0x80) !== 0 ? 0x84 - sample : sample - 0x84;
}

export function encodeUlawSample(input: number): number {
  let sample = Math.max(-32635, Math.min(32635, Math.trunc(input)));
  const sign = sample < 0 ? 0x80 : 0;
  if (sample < 0) sample = -sample;
  sample += 0x84;
  let exponent = 7;
  for (let mask = 0x4000; exponent > 0 && (sample & mask) === 0; mask >>= 1) exponent--;
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

export function ulawToPcmWav(ulaw: Uint8Array): Uint8Array {
  if (!ulaw.byteLength || ulaw.byteLength > MAX_WAV_BYTES / 2) throw new Error("Invalid or oversized ulaw audio");
  const pcmBytes = ulaw.byteLength * 2;
  const wav = new Uint8Array(44 + pcmBytes);
  const view = new DataView(wav.buffer);
  wav.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + pcmBytes, true);
  wav.set([0x57, 0x41, 0x56, 0x45], 8);
  wav.set([0x66, 0x6d, 0x74, 0x20], 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  wav.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, pcmBytes, true);
  for (let i = 0; i < ulaw.length; i++) view.setInt16(44 + i * 2, decodeUlawByte(ulaw[i]), true);
  return wav;
}

type PcmWav = { samples: Int16Array; channels: number; sampleRate: number };

function parsePcmWav(wav: Uint8Array): PcmWav {
  if (wav.byteLength < 44 || wav.byteLength > MAX_WAV_BYTES) throw new Error("Invalid or oversized WAV audio");
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const ascii = (offset: number, length: number) => String.fromCharCode(...wav.subarray(offset, offset + length));
  if (ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") throw new Error("TTS output is not a RIFF/WAVE file");
  let offset = 12, format = 0, channels = 0, sampleRate = 0, bits = 0, blockAlign = 0;
  let dataOffset = -1, dataSize = 0;
  while (offset + 8 <= wav.byteLength) {
    const id = ascii(offset, 4);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8, end = start + size;
    if (end > wav.byteLength) throw new Error("Malformed WAV chunk length");
    if (id === "fmt ") {
      if (size < 16) throw new Error("Malformed WAV format chunk");
      format = view.getUint16(start, true);
      channels = view.getUint16(start + 2, true);
      sampleRate = view.getUint32(start + 4, true);
      blockAlign = view.getUint16(start + 12, true);
      bits = view.getUint16(start + 14, true);
    } else if (id === "data") {
      dataOffset = start; dataSize = size;
    }
    offset = end + (size & 1);
  }
  if (format !== 1 || bits !== 16 || (channels !== 1 && channels !== 2) || sampleRate < 8000 || sampleRate > 48000 || blockAlign !== channels * 2 || dataOffset < 0 || dataSize < blockAlign) {
    throw new Error("TTS WAV must be PCM16 mono or stereo at 8-48 kHz");
  }
  if (dataSize % blockAlign !== 0) throw new Error("Malformed WAV sample alignment");
  const count = dataSize / blockAlign;
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    const left = view.getInt16(dataOffset + i * blockAlign, true);
    samples[i] = channels === 1 ? left : Math.trunc((left + view.getInt16(dataOffset + i * blockAlign + 2, true)) / 2);
  }
  return { samples, channels, sampleRate };
}

/** Converts PCM16 mono/stereo WAV to 8 kHz G.711 mu-law for Asterisk. */
export function pcmWavToUlaw(wav: Uint8Array): Uint8Array {
  const pcm = parsePcmWav(wav);
  const outLength = Math.floor(pcm.samples.length * SAMPLE_RATE / pcm.sampleRate);
  if (!outLength || outLength > SAMPLE_RATE * 90) throw new Error("TTS WAV duration is outside the 90-second limit");
  const output = new Uint8Array(outLength);
  const scale = pcm.sampleRate / SAMPLE_RATE;
  for (let i = 0; i < outLength; i++) {
    const position = i * scale;
    const left = Math.floor(position);
    const right = Math.min(left + 1, pcm.samples.length - 1);
    const fraction = position - left;
    const sample = pcm.samples[left] * (1 - fraction) + pcm.samples[right] * fraction;
    output[i] = encodeUlawSample(sample);
  }
  return output;
}
