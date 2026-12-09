import { setTimeout as sleep } from "node:timers/promises";
import { parseBusinessConfig, type BusinessConfig } from "../src/config/business.js";
import type {
  ChatMessage,
  LLMProvider,
  LLMStreamOptions,
  PcmChunk,
  STTEvent,
  STTOpenOptions,
  STTProvider,
  STTStream,
  TTSOptions,
  TTSProvider,
} from "../src/sdk/types.js";
import type { Logger, ServerMessage, Transport } from "../src/voice/session.js";

export function testConfig(
  overrides: Partial<{ greeting: string; bargeInMinWords: number; fillerMs: number; replyMode: "complete" | "stream" }> = {},
): BusinessConfig {
  return parseBusinessConfig({
    version: 1,
    business: { name: "Test Clinic", description: "A small test business that answers phone calls from customers.", hours: { "Mon-Sat": "10-8" } },
    agent: { name: "Priya", languages: ["en", "hi"], greeting: overrides.greeting ?? "Hello, Test Clinic, this is Priya." },
    facts: "Cleaning costs 1,200 rupees.",
    voice: {
      barge_in_min_words: overrides.bargeInMinWords ?? 2,
      silence_reprompt_ms: 60000,
      thinking_fillers: ["Hmm…"],
      thinking_filler_ms: overrides.fillerMs ?? 0,
      reply_mode: overrides.replyMode ?? "stream",
    },
  });
}

export class FakeSTT implements STTProvider {
  readonly id = "fake-stt";
  emit: (e: STTEvent) => void = () => {};
  received = 0;
  async open(options: STTOpenOptions): Promise<STTStream> {
    this.emit = options.onEvent;
    return {
      write: () => {
        this.received++;
      },
      close: async () => {},
    };
  }
}

export class FakeLLM implements LLMProvider {
  readonly id = "fake-llm";
  calls: ChatMessage[][] = [];
  constructor(
    public reply: string | ((messages: ChatMessage[]) => string),
    public firstTokenDelayMs = 0,
    public perWordDelayMs = 1,
  ) {}
  async *stream({ messages, signal }: LLMStreamOptions): AsyncIterable<string> {
    this.calls.push(messages.map((m) => ({ ...m })));
    const text = typeof this.reply === "function" ? this.reply(messages) : this.reply;
    if (this.firstTokenDelayMs) await sleep(this.firstTokenDelayMs, undefined, { signal });
    for (const word of text.split(" ")) {
      if (signal.aborted) return;
      await sleep(this.perWordDelayMs, undefined, { signal });
      yield `${word} `;
    }
  }
}

/** 1 kHz sample rate so 1 sample = 1 ms; each character = 10 ms of audio, delivered in 4 chunks. */
export class FakeTTS implements TTSProvider {
  readonly id = "fake-tts";
  readonly sampleRate = 1000;
  constructor(public chunkDelayMs = 2) {}
  async *synthesize(text: string, { signal }: TTSOptions): AsyncIterable<PcmChunk> {
    const totalSamples = text.length * 10;
    const per = Math.ceil(totalSamples / 4);
    for (let sent = 0; sent < totalSamples; sent += per) {
      await sleep(this.chunkDelayMs, undefined, { signal });
      if (signal.aborted) return;
      yield Buffer.alloc(Math.min(per, totalSamples - sent) * 2);
    }
  }
}

export class RecordingTransport implements Transport {
  json: ServerMessage[] = [];
  audioBytes = 0;
  closed = false;
  sendJson(message: ServerMessage): void {
    this.json.push(message);
  }
  sendAudio(chunk: PcmChunk): void {
    this.audioBytes += chunk.length;
  }
  close(): void {
    this.closed = true;
  }
  of<T extends ServerMessage["type"]>(type: T): Extract<ServerMessage, { type: T }>[] {
    return this.json.filter((m) => m.type === type) as Extract<ServerMessage, { type: T }>[];
  }
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await sleep(2);
  }
}
