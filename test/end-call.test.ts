import { describe, expect, it } from "vitest";
import { END_CALL_MARKER, EndCallFilter } from "../src/voice/end-call.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeLLM, FakeSTT, FakeTTS, RecordingTransport, silentLogger, testConfig, waitFor } from "./helpers.js";

function setup(llm: FakeLLM, maxCallMs?: number) {
  const stt = new FakeSTT();
  const transport = new RecordingTransport();
  const session = new VoiceSession({
    config: testConfig(),
    providers: { stt, llm, tts: new FakeTTS() },
    transport,
    logger: silentLogger,
    clearAckTimeoutMs: 200,
    maxCallMs,
  });
  return { stt, llm, transport, session };
}

async function greet(ctx: ReturnType<typeof setup>) {
  await ctx.session.start();
  await waitFor(() => ctx.transport.of("agent_done").length === 1);
  ctx.session.handleMessage({ type: "playback_idle" });
  await waitFor(() => ctx.session.currentState === "listening");
}

describe("EndCallFilter", () => {
  it("removes the marker even when it arrives in pieces", () => {
    const filter = new EndCallFilter();
    const out = ["Okay, take care. Bye! [[EN", "D_CA", "LL]]"].map((d) => filter.push(d)).join("") + filter.flush();
    expect(out).toBe("Okay, take care. Bye! ");
    expect(filter.found).toBe(true);
  });

  it("lets ordinary brackets through", () => {
    const filter = new EndCallFilter();
    const out = ["Room [", "2] is ", "free["].map((d) => filter.push(d)).join("") + filter.flush();
    expect(out).toBe("Room [2] is free[");
    expect(filter.found).toBe(false);
  });
});

describe("ending the call", () => {
  it("hangs up after the goodbye when the model says the conversation is over", async () => {
    const ctx = setup(new FakeLLM(`You're welcome, take care. Bye! ${END_CALL_MARKER}`));
    await greet(ctx);
    ctx.stt.emit({ type: "final", text: "That's all, thanks. Bye." });
    ctx.stt.emit({ type: "end_of_turn" });
    await waitFor(() => ctx.transport.of("agent_done").length === 2);
    expect(ctx.transport.closed).toBe(false); // the goodbye is still playing
    ctx.session.handleMessage({ type: "playback_idle" });

    await waitFor(() => ctx.transport.closed);
    expect(ctx.transport.of("hangup")[0]?.reason).toBe("conversation finished");
    expect(ctx.session.transcript.at(-1)).toEqual({ role: "assistant", content: "You're welcome, take care. Bye!" });
    expect(ctx.transport.of("assistant_sentence").map((m) => m.text).join(" ")).not.toContain("END_CALL");
    expect(ctx.llm.calls[0]![0]!.content).toContain(END_CALL_MARKER);
  });

  it("keeps the call open if the caller talks over the goodbye", async () => {
    const ctx = setup(new FakeLLM(`Okay, have a lovely day, goodbye then! ${END_CALL_MARKER}`));
    await greet(ctx);
    ctx.stt.emit({ type: "final", text: "Bye." });
    ctx.stt.emit({ type: "end_of_turn" });
    await waitFor(() => ctx.session.currentState === "speaking");
    ctx.stt.emit({ type: "final", text: "Wait, one more thing" });
    await waitFor(() => ctx.transport.of("clear").length === 1);
    ctx.session.handleMessage({ type: "cleared", turnId: ctx.transport.of("clear")[0]!.turnId, playedMs: 100 });
    await new Promise((r) => setTimeout(r, 50));
    expect(ctx.transport.closed).toBe(false);
    expect(ctx.transport.of("hangup")).toHaveLength(0);
  });

  it("wraps up and hangs up at the time limit", async () => {
    const ctx = setup(new FakeLLM("Sure."), 300);
    await greet(ctx);
    await waitFor(() => ctx.transport.of("agent_done").length === 2, 3000);
    expect(ctx.transport.of("assistant_sentence").map((m) => m.text).join(" ")).toContain("wrap up this call");
    ctx.session.handleMessage({ type: "playback_idle" });
    await waitFor(() => ctx.transport.closed);
    expect(ctx.transport.of("hangup")[0]?.reason).toBe("time limit");
  });

  it("lets the agent finish its answer before wrapping up", async () => {
    const ctx = setup(new FakeLLM("We are open from ten to eight on weekdays and Saturdays."), 400);
    await greet(ctx);
    ctx.stt.emit({ type: "final", text: "What are your hours?" });
    ctx.stt.emit({ type: "end_of_turn" });
    await waitFor(() => ctx.transport.of("agent_done").length === 2);
    await new Promise((r) => setTimeout(r, 450)); // limit passes while the answer is still playing
    expect(ctx.transport.of("agent_done")).toHaveLength(2);
    ctx.session.handleMessage({ type: "playback_idle" });
    await waitFor(() => ctx.transport.of("agent_done").length === 3);
    expect(ctx.transport.of("assistant_sentence").map((m) => m.text).join(" ")).toContain("wrap up this call");
    ctx.session.handleMessage({ type: "playback_idle" });
    await waitFor(() => ctx.transport.closed);
    expect(ctx.transport.of("hangup")[0]?.reason).toBe("time limit");
  });
});
