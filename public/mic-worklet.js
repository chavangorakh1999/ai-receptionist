// Captures microphone audio, resamples it to the target rate (16 kHz) and posts
// 20 ms frames of 16-bit PCM to the main thread.
class MicProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetRate = options.processorOptions.targetRate;
    this.ratio = sampleRate / this.targetRate; // `sampleRate` is the context rate, e.g. 48000
    this.frameSize = Math.round(this.targetRate / 50); // 20 ms
    this.frame = new Int16Array(this.frameSize);
    this.filled = 0;
    this.pos = 0; // fractional read position into the current input block
    this.last = 0; // last input sample of the previous block
    this.smooth = 0; // one-pole low-pass state, reduces aliasing when downsampling
    this.alpha = Math.min(1, (2 * Math.PI * (this.targetRate * 0.45)) / sampleRate);
  }

  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;

    const filtered = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      this.smooth += this.alpha * (input[i] - this.smooth);
      filtered[i] = this.smooth;
    }

    let pos = this.pos;
    for (; pos < filtered.length; pos += this.ratio) {
      const i = Math.floor(pos);
      const f = pos - i;
      const s0 = i < 0 ? this.last : filtered[i];
      const s1 = i + 1 < filtered.length ? filtered[i + 1] : filtered[i];
      const s = Math.max(-1, Math.min(1, s0 + (s1 - s0) * f));
      this.frame[this.filled++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.filled === this.frameSize) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(this.frameSize);
        this.filled = 0;
      }
    }
    this.pos = pos - filtered.length;
    this.last = filtered[filtered.length - 1];
    return true;
  }
}

registerProcessor("mic-processor", MicProcessor);
