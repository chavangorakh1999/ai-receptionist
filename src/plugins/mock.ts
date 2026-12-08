import { setTimeout as sleep } from "node:timers/promises";
import type {
  LLMProvider,
  LLMStreamOptions,
  PcmChunk,
  STTOpenOptions,
  STTProvider,
  STTStream,
  TTSOptions,
  TTSProvider,
} from "../sdk/types.js";
import { toneChunk } from "../voice/audio.js";

/**
 * Key-free providers so the browser, audio path, barge-in and UI can be tested without accounts.
 * Mock STT cannot understand speech: type messages in the browser instead.
 */
export class MockSTT implements STTProvider {
  readonly id = "mock-stt";
  async open(_options: STTOpenOptions): Promise<STTStream> {
    return { write() {}, async close() {} };
  }
}

export class MockLLM implements LLMProvider {
  readonly id = "mock-llm";
  async *stream({ messages, signal }: LLMStreamOptions): AsyncIterable<string> {
    const last = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const reply = `You said: ${last}. This is the mock model, so I am only repeating you. Add real API keys to hear a real answer.`;
    for (const word of reply.split(" ")) {
      if (signal.aborted) return;
      await sleep(25, undefined, { signal }).catch(() => undefined);
      yield `${word} `;
    }
  }
}

/** Plays a soft tone, about 55 ms per character, so playback and barge-in can be exercised. */
export class MockTTS implements TTSProvider {
  readonly id = "mock-tts";
  readonly sampleRate = 24000;
  async *synthesize(text: string, { signal }: TTSOptions): AsyncIterable<PcmChunk> {
    const totalMs = Math.min(6000, text.length * 55);
    const frequency = 330 + (text.length % 5) * 40;
    for (let sent = 0; sent < totalMs; sent += 200) {
      if (signal.aborted) return;
      await sleep(20, undefined, { signal }).catch(() => undefined);
      yield toneChunk(Math.min(200, totalMs - sent), this.sampleRate, frequency);
    }
  }
}
