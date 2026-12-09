import { describe, expect, it } from "vitest";
import { parseBusinessConfig } from "../src/config/business.js";
import { detectLanguage, localized } from "../src/voice/language.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeLLM, FakeSTT, FakeTTS, RecordingTransport, silentLogger, waitFor } from "./helpers.js";

describe("detectLanguage", () => {
  const both = ["en", "hi"];
  it("uses the script of the transcript", () => {
    expect(detectLanguage("मुझे अपॉइंटमेंट चाहिए", both)).toBe("hi");
    expect(detectLanguage("What time do you open?", both)).toBe("en");
    expect(detectLanguage("मुझे cleaning करवानी है", both)).toBe("hi"); // mostly Devanagari
  });
  it("uses the recogniser's tag to tell Hindi from Marathi", () => {
    expect(detectLanguage("मला अपॉइंटमेंट हवी आहे", ["en", "hi", "mr"], ["mr-IN"])).toBe("mr");
    expect(detectLanguage("मुझे अपॉइंटमेंट चाहिए", ["en", "hi", "mr"], ["hi-IN"])).toBe("hi");
  });
  it("returns undefined when it can't tell", () => {
    expect(detectLanguage("123 ?", both)).toBeUndefined();
  });
});

describe("localized", () => {
  it("picks the caller's language, then the first language", () => {
    const line = { en: "Bye!", hi: "बाय!" };
    expect(localized(line, "hi", "en")).toBe("बाय!");
    expect(localized(line, "ta", "en")).toBe("Bye!");
    expect(localized("Same for all", "hi", "en")).toBe("Same for all");
  });
});

function setup(llm: FakeLLM, voice: Record<string, unknown> = {}) {
  const stt = new FakeSTT();
  const transport = new RecordingTransport();
  const config = parseBusinessConfig({
    version: 1,
    business: { name: "Test Clinic", description: "A small test business that answers phone calls from customers." },
    agent: {
      name: "Priya",
      gender: "female",
      languages: ["en", "hi"],
      greeting: { en: "Hello, Test Clinic.", hi: "नमस्ते, टेस्ट क्लीनिक।" },
    },
    voice: {
      silence_reprompt_ms: 2000,
      thinking_filler_ms: 0,
      reprompt: { en: "Hello? Are you there?", hi: "हैलो? आप लाइन पर हैं?" },
      ...voice,
    },
  });
  const session = new VoiceSession({ config, providers: { stt, llm, tts: new FakeTTS() }, transport, logger: silentLogger });
  return { stt, llm, transport, session };
}

async function greet(ctx: ReturnType<typeof setup>) {
  await ctx.session.start();
  await waitFor(() => ctx.transport.of("agent_done").length === 1);
  ctx.session.handleMessage({ type: "playback_idle" });
}

describe("replying in the caller's language", () => {
  it("greets in the first language, then follows the caller into Hindi", async () => {
    const ctx = setup(new FakeLLM("जी, हम सुबह दस बजे खुलते हैं।"));
    await greet(ctx);
    expect(ctx.transport.of("assistant_sentence")[0]?.text).toBe("Hello, Test Clinic.");

    ctx.stt.emit({ type: "final", text: "आप कितने बजे खुलते हैं?", language: "hi-IN" });
    ctx.stt.emit({ type: "end_of_turn" });
    await waitFor(() => ctx.transport.of("agent_done").length === 2);

    expect(ctx.session.language).toBe("hi");
    expect(ctx.transport.of("user_final")[0]?.language).toBe("hi");
    const sent = ctx.llm.calls[0]!;
    expect(sent.at(-1)).toMatchObject({ role: "system", content: expect.stringContaining("speaking Hindi") });
    expect(sent[0]!.content).toContain("बताती हूँ"); // feminine forms for a female agent
  });

  it("speaks fixed lines like the reprompt in the caller's language", async () => {
    const ctx = setup(new FakeLLM("जी, बताइए।"));
    await greet(ctx);
    ctx.session.handleMessage({ type: "text", text: "नमस्ते" });
    await waitFor(() => ctx.transport.of("agent_done").length === 2);
    ctx.session.handleMessage({ type: "playback_idle" });
    await waitFor(() => ctx.transport.of("agent_done").length === 3, 4000);
    expect(ctx.transport.of("assistant_sentence").at(-1)?.text).toBe("हैलो? आप लाइन पर हैं?");
  });
});

describe("complete reply mode", () => {
  it("waits for the whole reply and speaks it in one go", async () => {
    const reply = "Sure. We open at ten. We close at eight.";
    const llm = new FakeLLM(reply, 0, 20);
    const ctx = setup(llm, { reply_mode: "complete" });
    await greet(ctx);
    ctx.session.handleMessage({ type: "text", text: "Hours?" });
    await waitFor(() => ctx.transport.of("agent_done").length === 2);

    const sentences = ctx.transport.of("assistant_sentence").slice(1);
    expect(sentences.map((m) => m.text)).toEqual([reply]);
    const metrics = ctx.transport.of("metrics").at(-1)!.metrics;
    expect(metrics.firstAudioMs!).toBeGreaterThanOrEqual(metrics.firstChunkMs!);
    expect(metrics.firstChunkMs!).toBeGreaterThan(9 * 20 - 10); // only after all 9 words arrived
  });
});
