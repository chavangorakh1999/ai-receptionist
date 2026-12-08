import type { PcmChunk, TTSOptions, TTSProvider } from "../sdk/types.js";
import { evenPcm } from "../voice/audio.js";

export interface OpenAITTSOptions {
  apiKey: string;
  model: string;
  voice: string;
  baseUrl?: string;
}

/**
 * OpenAI speech endpoint with `pcm` output (24 kHz, 16-bit mono), streamed per sentence.
 * Verify model and voice names against the current OpenAI docs.
 */
export class OpenAITTS implements TTSProvider {
  readonly id = "openai-tts";
  readonly sampleRate = 24000;
  constructor(private readonly options: OpenAITTSOptions) {}

  async *synthesize(text: string, { signal }: TTSOptions): AsyncIterable<PcmChunk> {
    const base = (this.options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    const res = await fetch(`${base}/audio/speech`, {
      method: "POST",
      signal,
      headers: { Authorization: `Bearer ${this.options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: this.options.model, voice: this.options.voice, input: text, response_format: "pcm" }),
    });
    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => "");
      throw new Error(`OpenAI TTS failed: HTTP ${res.status} ${detail.slice(0, 300)}`);
    }
    yield* evenPcm(res.body as unknown as AsyncIterable<Uint8Array>);
  }
}
