import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConversationStore } from "../src/store/index.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeLLM, FakeSTT, FakeTTS, RecordingTransport, silentLogger, testConfig, waitFor } from "./helpers.js";

let store: ConversationStore;
beforeEach(async () => {
  store = await ConversationStore.open({ dataDir: "memory" });
});
afterEach(async () => store.close());

const start = (id: string, startedAt = new Date("2026-12-10T05:00:00Z")) => ({
  id,
  channel: "web",
  business: "Test Clinic",
  startedAt,
  providers: { stt: "a", llm: "b", tts: "c" },
});

describe("ConversationStore", () => {
  it("saves a transcript with tool calls and lists calls newest first", async () => {
    await store.start(start("call-1", new Date("2026-12-10T05:00:00Z")));
    await store.start(start("call-2", new Date("2026-12-10T06:00:00Z")));
    await store.save(
      "call-1",
      [
        { role: "assistant", content: "Hello." },
        { role: "user", content: "Any slots tomorrow?" },
        { role: "assistant", content: "", toolCalls: [{ type: "tool_call", id: "t1", name: "check_availability", input: { date: "2026-12-11" } }] },
        { role: "tool", toolCallId: "t1", name: "check_availability", content: '{"status":"ok"}', isError: false },
        { role: "assistant", content: "Yes, 4 pm is free." },
      ],
      [{ tool: "check_availability", args: { date: "2026-12-11" }, status: "ok", at: Date.parse("2026-12-10T05:00:10Z"), write: false }],
      "en",
    );
    await store.end("call-1", "conversation finished", new Date("2026-12-10T05:02:00Z"));

    const list = await store.list();
    expect(list.map((c) => c.id)).toEqual(["call-2", "call-1"]);
    expect(list[1]).toMatchObject({ messages: 3, language: "en", endReason: "conversation finished", firstCallerMessage: "Any slots tomorrow?" });

    const call = await store.get("call-1");
    expect(call?.transcript).toHaveLength(5);
    expect(call?.transcript[2]?.toolCalls?.[0]).toMatchObject({ name: "check_availability", input: { date: "2026-12-11" } });
    expect(call?.transcript[3]).toMatchObject({ role: "tool", toolCallId: "t1", isError: false });
    expect(call?.toolExecutions).toEqual([
      { tool: "check_availability", args: { date: "2026-12-11" }, status: "ok", write: false, result: undefined, at: new Date("2026-12-10T05:00:10Z") },
    ]);
    expect(call?.endedAt).toEqual(new Date("2026-12-10T05:02:00Z"));
  });

  it("replaces the transcript on each save (a barge-in rewrites the last reply) and finds a call by id prefix", async () => {
    await store.start(start("abcdef-123"));
    const execution = { tool: "x", args: {}, status: "ok" as const, at: 0, write: false };
    await store.save("abcdef-123", [{ role: "assistant", content: "Our hours are ten to eight, and on Sundays we" }], [execution]);
    await store.save("abcdef-123", [{ role: "assistant", content: "Our hours are ten to eight…" }], [execution]);
    const call = await store.get("abcdef");
    expect(call?.transcript).toEqual([{ role: "assistant", content: "Our hours are ten to eight…" }]);
    expect(call?.toolExecutions).toHaveLength(1);
  });

  it("keeps the first end reason", async () => {
    await store.start(start("c"));
    await store.end("c", "conversation finished");
    await store.end("c", "socket closed");
    expect((await store.get("c"))?.endReason).toBe("conversation finished");
  });

  it("returns nothing for an unknown id", async () => {
    expect(await store.get("nope")).toBeUndefined();
  });
});

describe("VoiceSession with a recorder", () => {
  it("saves the conversation after each turn and how it ended", async () => {
    const stt = new FakeSTT();
    const transport = new RecordingTransport();
    const errors: unknown[] = [];
    const recorder = store.recorder(start("live"), (err) => errors.push(err));
    const session = new VoiceSession({
      config: testConfig({ greeting: "Hello." }),
      providers: { stt, llm: new FakeLLM("We open at ten."), tts: new FakeTTS(1) },
      transport,
      logger: silentLogger,
      recorder,
    });
    await session.start();
    await waitFor(() => transport.of("agent_done").length === 1);
    session.handleMessage({ type: "playback_idle" });

    stt.emit({ type: "final", text: "When do you open?" });
    stt.emit({ type: "end_of_turn" });
    await waitFor(() => transport.of("agent_done").length === 2);
    await recorder.flush();
    expect((await store.get("live"))?.transcript.map((m) => m.content)).toEqual(["Hello.", "When do you open?", "We open at ten."]);

    await session.close("caller hung up");
    await recorder.flush();
    const call = await store.get("live");
    expect(call).toMatchObject({ endReason: "caller hung up", language: "en" });
    expect(errors).toEqual([]);
  });
});
