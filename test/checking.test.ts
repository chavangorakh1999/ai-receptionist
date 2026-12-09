import { describe, expect, it } from "vitest";
import { parseBusinessConfig } from "../src/config/business.js";
import type { LLMProvider, LLMStreamOptions } from "../src/sdk/types.js";
import { CHECK_MARKER } from "../src/voice/end-call.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeLLM, FakeSTT, FakeTTS, RecordingTransport, silentLogger, waitFor } from "./helpers.js";

/** Streams the given pieces as-is, then optionally throws. */
class ScriptedLLM implements LLMProvider {
  readonly id = "scripted";
  constructor(private readonly pieces: string[], private readonly failAfter = false) {}
  async *stream(_options: LLMStreamOptions): AsyncIterable<string> {
    for (const piece of this.pieces) {
      await new Promise((r) => setTimeout(r, 5));
      yield piece;
    }
    if (this.failAfter) throw new Error("model fell over");
  }
}

function setup(llm: LLMProvider, replyMode: "complete" | "stream" = "complete") {
  const stt = new FakeSTT();
  const transport = new RecordingTransport();
  const config = parseBusinessConfig({
    version: 1,
    business: { name: "Test Clinic", description: "A small test business that answers phone calls from customers." },
    agent: { name: "Priya", languages: ["en", "hi"], greeting: "Hello." },
    voice: {
      thinking_filler_ms: 0,
      reply_mode: replyMode,
      checking_phrases: { en: ["Let me check."], hi: ["एक मिनट, चेक करके बताते हैं।"] },
      error_reply: "Sorry, say that again?",
    },
  });
  const session = new VoiceSession({ config, providers: { stt, llm, tts: new FakeTTS() }, transport, logger: silentLogger });
  return { stt, transport, session };
}

async function greetAndAsk(ctx: ReturnType<typeof setup>, text: string, doneCount = 2) {
  await ctx.session.start();
  await waitFor(() => ctx.transport.of("agent_done").length === 1);
  ctx.session.handleMessage({ type: "playback_idle" });
  await new Promise((r) => setTimeout(r, 100)); // let the clips render
  ctx.session.handleMessage({ type: "text", text });
  await waitFor(() => ctx.transport.of("agent_done").length === doneCount);
}

const sentences = (ctx: ReturnType<typeof setup>) => ctx.transport.of("assistant_sentence").slice(1).map((m) => m.text);

describe("let me check", () => {
  it("says it straight away for a live question, then the answer", async () => {
    const ctx = setup(new ScriptedLLM([`${CHECK_MARKER} We're `, "open right now, ", "until eight."]));
    await greetAndAsk(ctx, "Are you open right now?");
    expect(sentences(ctx)).toEqual(["Let me check.", "We're open right now, until eight."]);
    const metrics = ctx.transport.of("metrics").at(-1)!.metrics;
    expect(metrics.checkingMs!).toBeLessThan(metrics.firstAudioMs!);
    expect(ctx.session.transcript.at(-1)!.content).toBe("Let me check. We're open right now, until eight.");
  });

  it("works when the tag arrives in pieces, in stream mode too", async () => {
    const ctx = setup(new ScriptedLLM(["[[CH", "ECK]] Dr. Rao ", "is in today. "]), "stream");
    await greetAndAsk(ctx, "Is the doctor in today?");
    expect(sentences(ctx)[0]).toBe("Let me check.");
    expect(sentences(ctx).join(" ")).not.toContain("CHECK");
  });

  it("uses the caller's language", async () => {
    const ctx = setup(new ScriptedLLM([`${CHECK_MARKER} जी, आज शाम पाँच बजे का स्लॉट खाली है।`]));
    await greetAndAsk(ctx, "आज कोई स्लॉट खाली है?");
    expect(sentences(ctx)[0]).toBe("एक मिनट, चेक करके बताते हैं।");
  });

  it("is not said for ordinary questions", async () => {
    const ctx = setup(new FakeLLM("A cleaning is twelve hundred rupees."));
    await greetAndAsk(ctx, "How much is a cleaning?");
    expect(sentences(ctx)).toEqual(["A cleaning is twelve hundred rupees."]);
    expect(ctx.transport.of("metrics").at(-1)!.metrics.checkingMs).toBeUndefined();
  });

  it("still apologises if the model fails after 'let me check'", async () => {
    const ctx = setup(new ScriptedLLM([`${CHECK_MARKER} `], true));
    await greetAndAsk(ctx, "Any slots tomorrow?", 3);
    expect(sentences(ctx)).toEqual(["Let me check.", "Sorry, say that again?"]);
  });
});
