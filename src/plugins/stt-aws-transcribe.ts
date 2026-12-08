import {
  StartStreamTranscriptionCommand,
  TranscribeStreamingClient,
  type AudioStream,
  type LanguageCode,
  type StartStreamTranscriptionCommandInput,
  type StartStreamTranscriptionCommandOutput,
} from "@aws-sdk/client-transcribe-streaming";
import type { STTEvent, STTOpenOptions, STTProvider, STTStream } from "../sdk/types.js";
import { AsyncQueue } from "../voice/audio.js";

const LOCALES: Record<string, string> = {
  en: "en-IN", hi: "hi-IN", mr: "mr-IN", ta: "ta-IN", te: "te-IN", kn: "kn-IN",
  bn: "bn-IN", gu: "gu-IN", ml: "ml-IN", pa: "pa-IN",
};

/** Maps business language codes ("en", "hi") to Transcribe locales ("en-IN", "hi-IN"). */
export function transcribeLocales(languages: string[]): string[] {
  return [...new Set(languages.map((l) => (l.includes("-") ? l : (LOCALES[l] ?? l))))];
}

type SendOnly = { send(command: StartStreamTranscriptionCommand, options?: { abortSignal?: AbortSignal }): Promise<StartStreamTranscriptionCommandOutput> };

export interface AwsTranscribeOptions {
  region: string;
  /** Override locales, e.g. ["en-US"]. Defaults to the business languages mapped to Indian locales. */
  locales?: string[];
  /** Silence after speech (ms) before the caller's turn is considered finished. */
  endpointingMs?: number;
  /** Extra time (ms) to wait for Transcribe to finalise a partial result before ending the turn anyway. */
  finalGraceMs?: number;
  /** RMS level (0..32767) above which a 20 ms frame counts as voice. */
  vadThreshold?: number;
  /** For tests. */
  client?: SendOnly;
}

/**
 * Amazon Transcribe streaming. Transcribe has no end-of-turn signal, so this plug-in
 * detects it: a voice-activity check on the audio plus Transcribe's partial/final results.
 */
export class AwsTranscribeSTT implements STTProvider {
  readonly id = "aws-transcribe";
  private readonly client: SendOnly;

  constructor(private readonly options: AwsTranscribeOptions) {
    this.client = options.client ?? new TranscribeStreamingClient({ region: options.region });
  }

  async open({ languages, sampleRate, onEvent }: STTOpenOptions): Promise<STTStream> {
    const endpointingMs = this.options.endpointingMs ?? 600;
    const finalGraceMs = this.options.finalGraceMs ?? 700;
    const vadThreshold = this.options.vadThreshold ?? 400;
    const locales = this.options.locales?.length ? this.options.locales : transcribeLocales(languages);

    const audio = new AsyncQueue<Buffer>();
    const audioStream = (async function* (): AsyncIterable<AudioStream> {
      for await (const chunk of audio) yield { AudioEvent: { AudioChunk: chunk } };
    })();

    const input: StartStreamTranscriptionCommandInput = {
      MediaEncoding: "pcm",
      MediaSampleRateHertz: sampleRate,
      EnablePartialResultsStabilization: true,
      PartialResultsStability: "medium",
      AudioStream: audioStream,
    };
    if (locales.length > 1) {
      input.IdentifyMultipleLanguages = true;
      input.LanguageOptions = locales.join(",");
    } else {
      input.LanguageCode = (locales[0] ?? "en-IN") as LanguageCode;
    }

    const abort = new AbortController();
    // Not awaited: Transcribe may wait for audio before answering, and audio is only written once open() returns.
    const responsePromise = this.client.send(new StartStreamTranscriptionCommand(input), { abortSignal: abort.signal });

    let closing = false;
    let lastVoiceAt = 0;
    let lastTextAt = 0;
    let speaking = false;
    let hasText = false;
    let lastWasPartial = false;
    const turnIds = new Set<string>(); // results that belong to the current caller turn
    const consumed = new Set<string>(); // results already handed over at an end of turn
    const emit = (e: STTEvent) => {
      if (!closing) onEvent(e);
    };

    // Read transcripts.
    void (async () => {
      try {
        const response = await responsePromise;
        for await (const event of response.TranscriptResultStream ?? []) {
          for (const result of event.TranscriptEvent?.Transcript?.Results ?? []) {
            const id = result.ResultId ?? "";
            if (consumed.has(id)) continue; // late update for speech already answered
            const text = result.Alternatives?.[0]?.Transcript?.trim();
            if (!text) continue;
            turnIds.add(id);
            hasText = true;
            lastTextAt = Date.now();
            lastWasPartial = Boolean(result.IsPartial);
            emit(
              result.IsPartial
                ? { type: "interim", text }
                : { type: "final", text, language: result.LanguageCode ?? undefined },
            );
          }
        }
      } catch (err) {
        if (!closing && !abort.signal.aborted) emit({ type: "error", error: err as Error });
      }
    })();

    // Decide when the caller has finished.
    const timer = setInterval(() => {
      if (!hasText) return;
      const quietFor = Date.now() - Math.max(lastVoiceAt, lastTextAt);
      const ready = quietFor >= endpointingMs && (!lastWasPartial || quietFor >= endpointingMs + finalGraceMs);
      if (!ready) return;
      for (const id of turnIds) consumed.add(id);
      turnIds.clear();
      hasText = false;
      emit({ type: "end_of_turn" });
    }, 50);

    return {
      write(chunk) {
        if (closing) return;
        audio.push(chunk);
        if (rms(chunk) >= vadThreshold) {
          lastVoiceAt = Date.now();
          if (!speaking) {
            speaking = true;
            emit({ type: "speech_started" });
          }
        } else if (speaking && Date.now() - lastVoiceAt > 200) {
          speaking = false;
        }
      },
      async close() {
        closing = true;
        clearInterval(timer);
        audio.close();
        setTimeout(() => abort.abort(), 2000).unref();
      },
    };
  }
}

/** Root-mean-square level of a PCM16 chunk, 0..32767. */
export function rms(chunk: Buffer): number {
  const samples = Math.floor(chunk.length / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const v = chunk.readInt16LE(i * 2);
    sum += v * v;
  }
  return Math.sqrt(sum / samples);
}
