import type { PcmChunk, TTSOptions, TTSProvider } from "../sdk/types.js";
import { evenPcm } from "../voice/audio.js";

export interface ElevenLabsOptions {
  apiKey: string;
  voiceId: string;
  /** A low-latency multilingual model. Verify current model IDs in the ElevenLabs docs. */
  modelId?: string;
  /** 0..1. Lower sounds more expressive and varied; higher sounds steadier and flatter. */
  stability?: number;
  /** 0..1. How closely to stick to the original voice. */
  similarityBoost?: number;
  /** 0..1. Exaggerates the voice's style; adds latency above 0. */
  style?: number;
  /** 0.7..1.2. Speaking speed; slightly below 1 by default for a calmer phone pace. */
  speed?: number;
}

/**
 * ElevenLabs streaming text-to-speech, one HTTP request per sentence, raw PCM output.
 * Docs: https://elevenlabs.io/docs/api-reference/text-to-speech/stream (verify against current docs).
 */
export class ElevenLabsTTS implements TTSProvider {
  readonly id = "elevenlabs";
  readonly sampleRate = 24000;
  constructor(private readonly options: ElevenLabsOptions) {}

  /** Turned off for this process if the API rejects request stitching (e.g. a model without it). */
  private stitching = true;

  async *synthesize(text: string, { signal, previousText, turnContext }: TTSOptions): AsyncIterable<PcmChunk> {
    // Request stitching: passing the IDs of this reply's earlier sentences makes ElevenLabs continue
    // the same intonation instead of starting each sentence fresh.
    const ids = (turnContext?.elevenlabsRequestIds as string[] | undefined) ?? [];
    let res = await this.request(text, signal, previousText, this.stitching ? ids.slice(-3) : []);
    if (!res.ok && (res.status === 400 || res.status === 422) && this.stitching && ids.length) {
      this.stitching = false;
      await res.body?.cancel();
      res = await this.request(text, signal, previousText, []);
    }
    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => "");
      throw new Error(`ElevenLabs TTS failed: HTTP ${res.status} ${detail.slice(0, 300)}`);
    }
    const requestId = res.headers.get("request-id");
    if (turnContext && requestId) turnContext.elevenlabsRequestIds = [...ids, requestId];
    yield* evenPcm(res.body as unknown as AsyncIterable<Uint8Array>);
  }

  private request(text: string, signal: AbortSignal, previousText: string | undefined, previousRequestIds: string[]) {
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(this.options.voiceId)}/stream?output_format=pcm_${this.sampleRate}`;
    return fetch(url, {
      method: "POST",
      signal,
      headers: { "xi-api-key": this.options.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        model_id: this.options.modelId ?? "eleven_flash_v2_5",
        previous_text: previousText || undefined,
        previous_request_ids: previousRequestIds.length ? previousRequestIds : undefined,
        voice_settings: {
          stability: this.options.stability ?? 0.4,
          similarity_boost: this.options.similarityBoost ?? 0.75,
          style: this.options.style ?? 0,
          use_speaker_boost: true,
          speed: this.options.speed ?? 0.92,
        },
      }),
    });
  }
}
