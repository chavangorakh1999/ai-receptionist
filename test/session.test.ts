import { describe, expect, it } from "vitest";
import { spokenText, VoiceSession } from "../src/voice/session.js";
import { FakeLLM, FakeSTT, FakeTTS, RecordingTransport, silentLogger, testConfig, waitFor } from "./helpers.js";

function setup(llm = new FakeLLM("We are open from ten to eight."), tts = new FakeTTS()) {
  const stt = new FakeSTT();
  const transport = new RecordingTransport();
  const session = new VoiceSession({
    config: testConfig(),
    providers: { stt, llm, tts },
    transport,
    logger: silentLogger,
    clearAckTimeoutMs: 200,
  });
  return { stt, llm, tts, transport, session };
}

async function startAndFinishGreeting(ctx: ReturnType<typeof setup>) {
  await ctx.session.start();
  await waitFor(() => ctx.transport.of("agent_done").length === 1);
  ctx.session.handleMessage({ type: "playback_idle" });
  await waitFor(() => ctx.session.currentState === "listening");
}

describe("VoiceSession", () => {
  it("greets the caller on start and records the greeting", async () => {
    const ctx = setup();
    await startAndFinishGreeting(ctx);
    expect(ctx.transport.of("ready")[0]?.outputSampleRate).toBe(1000);
    expect(ctx.transport.of("audio_start")).toHaveLength(1);
    expect(ctx.transport.audioBytes).toBeGreaterThan(0);
    expect(ctx.session.transcript).toEqual([{ role: "assistant", content: "Hello, Test Clinic, this is Priya." }]);
    expect(ctx.llm.calls).toHaveLength(0);
  });

  it("answers a caller turn with the system prompt and history", async () => {
    const ctx = setup();
    await startAndFinishGreeting(ctx);

    ctx.stt.emit({ type: "final", text: "What are your hours?" });
    ctx.stt.emit({ type: "end_of_turn" });
    await waitFor(() => ctx.transport.of("agent_done").length === 2);

    const sent = ctx.llm.calls[0]!;
    expect(sent[0]?.role).toBe("system");
    expect(sent[0]?.content).toContain("Cleaning costs 1,200 rupees.");
    expect(sent.at(-2)).toEqual({ role: "user", content: "What are your hours?" });
    expect(ctx.session.transcript.at(-1)).toEqual({ role: "assistant", content: "We are open from ten to eight." });

    const metrics = ctx.transport.of("metrics").at(-1)!.metrics;
    expect(metrics.kind).toBe("reply");
    expect(metrics.llmFirstTokenMs).toBeTypeOf("number");
    expect(metrics.firstAudioMs).toBeTypeOf("number");
    expect(metrics.interrupted).toBe(false);
  });

  it("stops talking when the caller barges in and keeps only what was heard", async () => {
    const long = "First sentence is here. Second sentence follows now. Third sentence never gets heard.";
    const ctx = setup(new FakeLLM(long), new FakeTTS(15));
    await startAndFinishGreeting(ctx);

    ctx.stt.emit({ type: "final", text: "Tell me everything." });
    ctx.stt.emit({ type: "end_of_turn" });
    await waitFor(() => ctx.transport.of("audio_start").length === 2);
    await waitFor(() => ctx.transport.of("assistant_sentence").length >= 2);

    ctx.stt.emit({ type: "interim", text: "wait please" });
    const clear = ctx.transport.of("clear")[0];
    expect(clear?.turnId).toBe(2);
    expect(ctx.session.currentState).toBe("listening");

    // The browser says it played the first sentence (23 chars * 10 ms) and a bit more.
    ctx.session.handleMessage({ type: "cleared", turnId: 2, playedMs: 250 });
    const last = ctx.session.transcript.at(-1)!;
    expect(last.role).toBe("assistant");
    expect(last.content.startsWith("First sentence is here.")).toBe(true);
    expect(last.content).not.toContain("Third");
    expect(last.content.endsWith("…")).toBe(true);

    // The caller's full utterance then becomes the next turn.
    ctx.stt.emit({ type: "final", text: "wait please, what about prices?" });
    ctx.stt.emit({ type: "end_of_turn" });
    await waitFor(() => ctx.llm.calls.length === 2);
    expect(ctx.llm.calls[1]!.at(-2)).toEqual({ role: "user", content: "wait please, what about prices?" });
  });

  it("falls back to an estimate when the browser never acknowledges the clear", async () => {
    const ctx = setup(new FakeLLM("One two three four. Five six seven eight."), new FakeTTS(15));
    await startAndFinishGreeting(ctx);
    ctx.stt.emit({ type: "final", text: "Hi there" });
    ctx.stt.emit({ type: "end_of_turn" });
    await waitFor(() => ctx.transport.of("audio_start").length === 2);
    ctx.stt.emit({ type: "interim", text: "hold on" });
    await waitFor(() => ctx.transport.of("assistant_interrupted").length === 1, 1000);
    expect(ctx.session.transcript.at(-1)?.role).toBe("assistant");
  });

  it("merges a caller's continued speech when the agent had not started speaking", async () => {
    const ctx = setup(new FakeLLM("Sure.", 80));
    await startAndFinishGreeting(ctx);

    ctx.stt.emit({ type: "final", text: "Hello," });
    ctx.stt.emit({ type: "end_of_turn" });
    await waitFor(() => ctx.llm.calls.length === 1);
    // Still thinking (first token delayed 80 ms): the caller keeps talking.
    ctx.stt.emit({ type: "interim", text: "I wanted to ask" });
    expect(ctx.transport.of("clear")).toHaveLength(0); // nothing was audible, nothing to clear
    ctx.stt.emit({ type: "final", text: "I wanted to ask about cleaning." });
    ctx.stt.emit({ type: "end_of_turn" });

    await waitFor(() => ctx.transport.of("agent_done").length === 2);
    const userMessages = ctx.session.transcript.filter((m) => m.role === "user");
    expect(userMessages).toEqual([{ role: "user", content: "Hello, I wanted to ask about cleaning." }]);
  });

  it("ignores its own voice picked up by the microphone", async () => {
    const ctx = setup(undefined, new FakeTTS(15));
    await ctx.session.start();
    await waitFor(() => ctx.transport.of("audio_start").length === 1);
    ctx.stt.emit({ type: "interim", text: "test clinic this is priya" });
    expect(ctx.transport.of("clear")).toHaveLength(0);
    ctx.stt.emit({ type: "interim", text: "sorry can you repeat" });
    expect(ctx.transport.of("clear")).toHaveLength(1);
  });

  it("accepts typed messages", async () => {
    const ctx = setup();
    await startAndFinishGreeting(ctx);
    ctx.session.handleMessage({ type: "text", text: "Do you take UPI?" });
    await waitFor(() => ctx.transport.of("agent_done").length === 2);
    expect(ctx.llm.calls[0]!.at(-2)).toEqual({ role: "user", content: "Do you take UPI?" });
  });

  it("reports LLM failures to the browser and returns to listening", async () => {
    const ctx = setup();
    ctx.llm.stream = async function* () {
      throw new Error("LLM request failed: HTTP 401");
    };
    await startAndFinishGreeting(ctx);
    ctx.session.handleMessage({ type: "text", text: "Hello?" });
    await waitFor(() => ctx.transport.of("error").length === 1);
    expect(ctx.transport.of("error")[0]?.message).toContain("401");

    // The caller hears an apology instead of silence.
    await waitFor(() => ctx.transport.of("agent_done").length === 3);
    expect(ctx.transport.of("assistant_sentence").map((m) => m.text).join(" ")).toContain("having a little trouble");
    expect(ctx.session.transcript.at(-1)?.content).toContain("having a little trouble");
    ctx.session.handleMessage({ type: "playback_idle" });
    await waitFor(() => ctx.session.currentState === "listening");
  });

  it("hangs up politely after three failed replies in a row", async () => {
    const ctx = setup();
    ctx.llm.stream = async function* () {
      throw new Error("LLM down");
    };
    await startAndFinishGreeting(ctx);
    for (let i = 1; i <= 3; i++) {
      ctx.session.handleMessage({ type: "text", text: `Attempt ${i}` });
      await waitFor(() => ctx.transport.of("agent_done").length === 1 + i * 2);
      ctx.session.handleMessage({ type: "playback_idle" });
    }
    await waitFor(() => ctx.transport.of("hangup").length === 1);
    expect(ctx.transport.closed).toBe(true);
  });
});

describe("spokenText", () => {
  const segments = [
    { text: "Hello there.", audioMs: 1000 },
    { text: "We open at ten in the morning.", audioMs: 2000 },
  ];
  it("keeps whole segments that were fully played", () => {
    expect(spokenText(segments, 1000)).toBe("Hello there.");
  });
  it("cuts a partly played segment at a word boundary", () => {
    expect(spokenText(segments, 2000)).toBe("Hello there. We open at");
  });
  it("returns nothing when nothing was heard", () => {
    expect(spokenText(segments, 0)).toBe("");
  });

  describe("thinking sound", () => {
    function slowSetup(firstTokenDelayMs: number) {
      const stt = new FakeSTT();
      const transport = new RecordingTransport();
      const llm = new FakeLLM("We are open from ten to eight.", firstTokenDelayMs);
      const session = new VoiceSession({
        config: testConfig({ fillerMs: 40 }),
        providers: { stt, llm, tts: new FakeTTS() },
        transport,
        logger: silentLogger,
        clearAckTimeoutMs: 200,
      });
      return { stt, llm, tts: new FakeTTS(), transport, session };
    }
    async function ask(ctx: ReturnType<typeof slowSetup>, text: string, doneCount: number) {
      ctx.stt.emit({ type: "final", text });
      ctx.stt.emit({ type: "end_of_turn" });
      await waitFor(() => ctx.transport.of("agent_done").length === doneCount);
      ctx.session.handleMessage({ type: "playback_idle" });
      await waitFor(() => ctx.session.currentState === "listening");
      return ctx.transport.of("metrics").at(-1)!.metrics;
    }

    it("plays when the reply is slow, keeps it out of history, and never twice in a row", async () => {
      const ctx = slowSetup(150);
      await startAndFinishGreeting(ctx);

      const first = await ask(ctx, "What are your hours?", 2);
      expect(first.fillerMs).toBeTypeOf("number");
      expect(first.fillerMs!).toBeLessThan(first.firstAudioMs!);
      expect(ctx.transport.of("audio_start").filter((m) => m.turnId === first.turnId)).toHaveLength(1);
      expect(ctx.session.transcript.at(-1)).toEqual({ role: "assistant", content: "We are open from ten to eight." });

      const second = await ask(ctx, "And on Sunday?", 3);
      expect(second.fillerMs).toBeUndefined();

      const third = await ask(ctx, "Thanks.", 4);
      expect(third.fillerMs).toBeTypeOf("number");
    });

    it("does not play when the reply is quick", async () => {
      const ctx = slowSetup(0);
      await startAndFinishGreeting(ctx);
      const metrics = await ask(ctx, "What are your hours?", 2);
      expect(metrics.fillerMs).toBeUndefined();
    });

    it("an interruption during the thinking sound keeps the caller's words for the next reply", async () => {
      const ctx = slowSetup(300);
      await startAndFinishGreeting(ctx);
      ctx.stt.emit({ type: "final", text: "What are your hours" });
      ctx.stt.emit({ type: "end_of_turn" });
      await waitFor(() => ctx.transport.of("metrics").length === 1 && ctx.transport.audioBytes > 0 && ctx.session.currentState === "speaking");
      ctx.stt.emit({ type: "final", text: "on Saturday?" });
      ctx.stt.emit({ type: "end_of_turn" });
      await waitFor(() => ctx.transport.of("agent_done").length === 2);

      expect(ctx.transport.of("clear")).toHaveLength(1);
      expect(ctx.llm.calls.at(-1)!.at(-2)).toEqual({ role: "user", content: "What are your hours on Saturday?" });
      expect(ctx.session.transcript.filter((m) => m.role === "assistant")).toHaveLength(2);
    });
  });
});
