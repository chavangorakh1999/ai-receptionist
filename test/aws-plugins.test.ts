import type { ConverseStreamCommand } from "@aws-sdk/client-bedrock-runtime";
import type { SynthesizeSpeechCommand } from "@aws-sdk/client-polly";
import type { StartStreamTranscriptionCommand } from "@aws-sdk/client-transcribe-streaming";
import { describe, expect, it } from "vitest";
import { BedrockLLM, toBedrockConversation } from "../src/plugins/llm-bedrock.js";
import { createProviders } from "../src/plugins/registry.js";
import { AwsTranscribeSTT, rms, transcribeLocales } from "../src/plugins/stt-aws-transcribe.js";
import { AwsPollyTTS } from "../src/plugins/tts-aws-polly.js";
import type { STTEvent } from "../src/sdk/types.js";
import { AsyncQueue } from "../src/voice/audio.js";
import { waitFor } from "./helpers.js";

const signal = new AbortController().signal;

describe("Bedrock", () => {
  it("starts the conversation with a user turn and merges repeated roles", () => {
    const { system, messages } = toBedrockConversation([
      { role: "system", content: "You are Priya." },
      { role: "assistant", content: "Hello, this is Priya." },
      { role: "user", content: "Hi" },
      { role: "user", content: "what are your hours?" },
      { role: "assistant", content: "Sorry, I'm having trouble." },
      { role: "assistant", content: "" },
    ]);
    expect(system).toEqual([{ text: "You are Priya." }]);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(messages[2]?.content).toEqual([{ text: "Hi\nwhat are your hours?" }]);
  });

  it("streams text deltas from ConverseStream", async () => {
    let sent: ConverseStreamCommand | undefined;
    const llm = new BedrockLLM({
      region: "ap-south-1",
      modelId: "test-model",
      client: {
        send: async (command) => {
          sent = command;
          return {
            $metadata: {},
            stream: (async function* () {
              yield { messageStart: { role: "assistant" } };
              yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "We open " } } };
              yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "at ten." } } };
              yield { messageStop: { stopReason: "end_turn" } };
            })(),
          } as never;
        },
      },
    });
    let text = "";
    for await (const d of llm.stream({ messages: [{ role: "user", content: "Hours?" }], signal, maxTokens: 50 })) text += d;
    expect(text).toBe("We open at ten.");
    expect(sent?.input.modelId).toBe("test-model");
    expect(sent?.input.inferenceConfig?.maxTokens).toBe(50);
  });
});

describe("Polly", () => {
  function polly(voiceId?: string) {
    const calls: SynthesizeSpeechCommand[] = [];
    const tts = new AwsPollyTTS({
      region: "ap-south-1",
      voiceId,
      client: {
        send: async (command) => {
          calls.push(command);
          return {
            $metadata: {},
            AudioStream: (async function* () {
              yield new Uint8Array(301); // odd length: must be re-framed to even PCM
              yield new Uint8Array(99);
            })(),
          } as never;
        },
      },
    });
    return { tts, calls };
  }

  it("requests 16 kHz PCM from the neural Kajal voice by default", async () => {
    const { tts, calls } = polly();
    let bytes = 0;
    for await (const chunk of tts.synthesize("Hello there.", { signal })) {
      expect(chunk.length % 2).toBe(0);
      bytes += chunk.length;
    }
    expect(bytes).toBe(400);
    expect(calls[0]?.input).toMatchObject({ OutputFormat: "pcm", SampleRate: "16000", VoiceId: "Kajal", Engine: "neural", LanguageCode: "en-IN" });
  });

  it("switches a bilingual voice to Hindi for Devanagari text", () => {
    expect(polly().tts.languageFor("नमस्ते, कैसे मदद करूँ?")).toBe("hi-IN");
    expect(polly("Joanna").tts.languageFor("नमस्ते")).toBeUndefined();
  });
});

describe("Transcribe", () => {
  type Results = Array<{ ResultId: string; IsPartial: boolean; Alternatives: Array<{ Transcript: string }> }>;

  function transcribe(options: { endpointingMs?: number } = {}) {
    const results = new AsyncQueue<Results>();
    let sent: StartStreamTranscriptionCommand | undefined;
    const stt = new AwsTranscribeSTT({
      region: "ap-south-1",
      endpointingMs: options.endpointingMs ?? 120,
      finalGraceMs: 150,
      vadThreshold: 400,
      client: {
        send: async (command) => {
          sent = command;
          return {
            $metadata: {},
            TranscriptResultStream: (async function* () {
              for await (const r of results) yield { TranscriptEvent: { Transcript: { Results: r } } };
            })(),
          } as never;
        },
      },
    });
    return { stt, results, sent: () => sent };
  }

  const loud = () => {
    const b = Buffer.alloc(640);
    for (let i = 0; i < 320; i++) b.writeInt16LE(i % 2 ? 3000 : -3000, i * 2);
    return b;
  };

  it("maps languages and enables multi-language identification", async () => {
    expect(transcribeLocales(["en", "hi", "hi-IN"])).toEqual(["en-IN", "hi-IN"]);
    const { stt, sent } = transcribe();
    const stream = await stt.open({ language: "multi", languages: ["en", "hi"], sampleRate: 16000, onEvent: () => {} });
    expect(sent()?.input).toMatchObject({ IdentifyMultipleLanguages: true, LanguageOptions: "en-IN,hi-IN", MediaEncoding: "pcm", MediaSampleRateHertz: 16000 });
    expect(sent()?.input.LanguageCode).toBeUndefined();
    await stream.close();

    const single = transcribe();
    const s2 = await single.stt.open({ language: "en", languages: ["en"], sampleRate: 16000, onEvent: () => {} });
    expect(single.sent()?.input.LanguageCode).toBe("en-IN");
    await s2.close();
  });

  it("emits interim and final text, then ends the turn after silence", async () => {
    const { stt, results } = transcribe();
    const events: STTEvent[] = [];
    const stream = await stt.open({ language: "multi", languages: ["en", "hi"], sampleRate: 16000, onEvent: (e) => events.push(e) });

    stream.write(loud());
    results.push([{ ResultId: "r1", IsPartial: true, Alternatives: [{ Transcript: "What are" }] }]);
    results.push([{ ResultId: "r1", IsPartial: false, Alternatives: [{ Transcript: "What are your hours?" }] }]);
    await waitFor(() => events.some((e) => e.type === "final"));
    expect(events.some((e) => e.type === "end_of_turn")).toBe(false);
    for (let i = 0; i < 20; i++) stream.write(Buffer.alloc(640)); // silence
    await waitFor(() => events.some((e) => e.type === "end_of_turn"));

    expect(events.map((e) => e.type)).toEqual(["speech_started", "interim", "final", "end_of_turn"]);
    await stream.close();
  });

  it("ignores late updates for speech that was already handed over", async () => {
    const { stt, results } = transcribe();
    const events: STTEvent[] = [];
    const stream = await stt.open({ language: "en", languages: ["en"], sampleRate: 16000, onEvent: (e) => events.push(e) });

    results.push([{ ResultId: "r1", IsPartial: true, Alternatives: [{ Transcript: "Book a cleaning" }] }]);
    // No final arrives: the turn still ends after the grace period, using the partial.
    await waitFor(() => events.some((e) => e.type === "end_of_turn"), 3000);
    results.push([{ ResultId: "r1", IsPartial: false, Alternatives: [{ Transcript: "Book a cleaning please" }] }]);
    results.push([{ ResultId: "r2", IsPartial: true, Alternatives: [{ Transcript: "tomorrow" }] }]);
    await waitFor(() => events.filter((e) => e.type === "interim").length === 2);

    const texts = events.filter((e) => e.type === "interim" || e.type === "final").map((e) => ("text" in e ? e.text : ""));
    expect(texts).toEqual(["Book a cleaning", "tomorrow"]);
    await stream.close();
  });

  it("measures audio level", () => {
    expect(rms(Buffer.alloc(640))).toBe(0);
    expect(rms(loud())).toBeCloseTo(3000, 0);
  });
});

describe("Transcribe start-up", () => {
  it("returns from open() before Transcribe answers, so audio can flow first", async () => {
    // A fake Transcribe that only answers after it has received the first audio chunk.
    const client = {
      async send(command: StartStreamTranscriptionCommand) {
        const audio = command.input.AudioStream![Symbol.asyncIterator]();
        await audio.next();
        return {
          TranscriptResultStream: (async function* () {
            yield { TranscriptEvent: { Transcript: { Results: [{ ResultId: "r1", IsPartial: false, Alternatives: [{ Transcript: "hello" }] }] } } };
          })(),
        } as never;
      },
    };
    const events: STTEvent[] = [];
    const stt = new AwsTranscribeSTT({ region: "ap-south-1", client });
    const stream = await stt.open({ language: "en", languages: ["en"], sampleRate: 16000, onEvent: (e) => events.push(e) });
    stream.write(Buffer.alloc(640));
    await waitFor(() => events.some((e) => e.type === "final"));
    await stream.close();
  });
});

describe("provider selection", () => {
  it("defaults to AWS and explains what is missing", () => {
    expect(() => createProviders({ AWS_REGION: "ap-south-1" })).toThrow(/BEDROCK_MODEL_ID/);
    const p = createProviders({ AWS_REGION: "ap-south-1", BEDROCK_MODEL_ID: "some-model" });
    expect([p.stt.id, p.llm.id, p.tts.id]).toEqual(["aws-transcribe", "bedrock/some-model", "aws-polly"]);
    expect(p.tts.sampleRate).toBe(16000);
  });
});
