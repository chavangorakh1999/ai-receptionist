import {
  PollyClient,
  SynthesizeSpeechCommand,
  type Engine,
  type LanguageCode,
  type SynthesizeSpeechCommandOutput,
  type VoiceId,
} from "@aws-sdk/client-polly";
import type { PcmChunk, TTSOptions, TTSProvider } from "../sdk/types.js";
import { evenPcm } from "../voice/audio.js";

type SendOnly = { send(command: SynthesizeSpeechCommand, options?: { abortSignal?: AbortSignal }): Promise<SynthesizeSpeechCommandOutput> };

/** Polly voices that speak both Indian English and Hindi. */
const BILINGUAL_HI_EN = new Set(["Kajal", "Aditi"]);
const DEVANAGARI = /[ऀ-ॿ]/;

export interface AwsPollyOptions {
  region: string;
  voiceId?: string;
  engine?: string;
  /** Speaking rate as a percentage, e.g. "92%" for slightly slower. "100%" sends plain text. */
  rate?: string;
  /** For tests. */
  client?: SendOnly;
}

/** Amazon Polly, raw 16 kHz PCM, one request per sentence. */
export class AwsPollyTTS implements TTSProvider {
  readonly id = "aws-polly";
  readonly sampleRate = 16000;
  private readonly client: SendOnly;
  private readonly voiceId: string;
  private readonly engine: string;
  private readonly rate: string;

  constructor(options: AwsPollyOptions) {
    this.client = options.client ?? new PollyClient({ region: options.region });
    this.voiceId = options.voiceId || "Kajal";
    this.engine = options.engine || "neural";
    this.rate = options.rate || "92%";
  }

  /** Bilingual voices need a language hint for Hindi text. */
  languageFor(text: string): LanguageCode | undefined {
    if (!BILINGUAL_HI_EN.has(this.voiceId)) return undefined;
    return DEVANAGARI.test(text) ? "hi-IN" : "en-IN";
  }

  async *synthesize(text: string, { signal }: TTSOptions): AsyncIterable<PcmChunk> {
    const response = await this.client.send(
      new SynthesizeSpeechCommand({
        ...(this.rate === "100%"
          ? { Text: text }
          : { Text: `<speak><prosody rate="${this.rate}">${escapeXml(text)}</prosody></speak>`, TextType: "ssml" as const }),
        OutputFormat: "pcm",
        SampleRate: String(this.sampleRate),
        VoiceId: this.voiceId as VoiceId,
        Engine: this.engine as Engine,
        LanguageCode: this.languageFor(text),
      }),
      { abortSignal: signal },
    );
    if (!response.AudioStream) throw new Error("Polly returned no audio");
    yield* evenPcm(response.AudioStream as unknown as AsyncIterable<Uint8Array>);
  }
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
