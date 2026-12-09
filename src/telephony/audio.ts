/**
 * Telephone audio: G.711 μ-law at 8 kHz, as phone networks (and Twilio Media Streams) carry it,
 * converted to and from the 16-bit PCM the voice engine uses.
 */

const BIAS = 0x84;
const CLIP = 32635;

export function mulawEncodeSample(sample: number): number {
  let s = Math.max(-CLIP, Math.min(CLIP, sample));
  const sign = s < 0 ? 0x80 : 0;
  if (sign) s = -s;
  s += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export function mulawDecodeSample(byte: number): number {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  const magnitude = (((mantissa << 3) + BIAS) << exponent) - BIAS;
  return sign ? -magnitude : magnitude;
}

const DECODE_TABLE = Int16Array.from({ length: 256 }, (_, i) => mulawDecodeSample(i));

/** μ-law bytes → PCM16 little-endian. */
export function mulawToPcm16(mulaw: Buffer): Buffer {
  const out = Buffer.alloc(mulaw.length * 2);
  for (let i = 0; i < mulaw.length; i++) out.writeInt16LE(DECODE_TABLE[mulaw[i]!]!, i * 2);
  return out;
}

/** PCM16 little-endian → μ-law bytes. */
export function pcm16ToMulaw(pcm: Buffer): Buffer {
  const out = Buffer.alloc(pcm.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = mulawEncodeSample(pcm.readInt16LE(i * 2));
  return out;
}

/**
 * Streaming sample-rate converter for PCM16 mono (linear interpolation, with a moving-average
 * low-pass when going down so speech doesn't alias). Keeps its position between chunks, so audio
 * converted piece by piece has no clicks at the joins.
 */
export class Resampler {
  private readonly step: number;
  private readonly window: number;
  private pos = 0;
  private prev = 0;
  private history: number[] = [];
  private odd?: number;

  constructor(
    readonly fromRate: number,
    readonly toRate: number,
  ) {
    this.step = fromRate / toRate;
    this.window = this.step > 1 ? Math.max(1, Math.round(this.step)) : 1;
  }

  push(pcm: Buffer): Buffer {
    let bytes = pcm;
    if (this.odd !== undefined) {
      bytes = Buffer.concat([Buffer.from([this.odd]), pcm]);
      this.odd = undefined;
    }
    if (bytes.length % 2) {
      this.odd = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    const count = bytes.length >> 1;
    if (this.fromRate === this.toRate) return Buffer.from(bytes);

    // Low-pass (moving average over `window` input samples) before taking fewer samples.
    const input = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      const sample = bytes.readInt16LE(i * 2);
      if (this.window > 1) {
        this.history.push(sample);
        if (this.history.length > this.window) this.history.shift();
        input[i] = this.history.reduce((a, b) => a + b, 0) / this.history.length;
      } else {
        input[i] = sample;
      }
    }

    // `pos` is measured from the sample before this chunk (`prev`), so index 0 = prev, 1 = input[0].
    const out: number[] = [];
    while (this.pos < count) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      const a = i === 0 ? this.prev : input[i - 1]!;
      const b = input[i]!;
      out.push(a + (b - a) * frac);
      this.pos += this.step;
    }
    this.pos -= count;
    if (count) this.prev = input[count - 1]!;

    const buf = Buffer.alloc(out.length * 2);
    out.forEach((v, i) => buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), i * 2));
    return buf;
  }
}
