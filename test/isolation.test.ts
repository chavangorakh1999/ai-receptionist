import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { callerRecap } from "../src/agent/caller-context.js";
import { parseMcpConfig } from "../src/mcp/config.js";
import { ToolGate, type GateContext } from "../src/mcp/gate.js";
import { McpHost, type CallContext } from "../src/mcp/host.js";
import type { ToolCall } from "../src/sdk/types.js";
import { ConversationStore } from "../src/store/index.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeLLM, FakeSTT, FakeTTS, RecordingTransport, silentLogger, testConfig, waitFor } from "./helpers.js";
import { demoHost, NOW } from "./mcp-helpers.js";

const ctx = (conversationId: string, callerId?: string): CallContext => ({
  conversationId,
  workspaceId: "default",
  channel: "web",
  callerId,
  callerVerified: false,
});
const call = (name: string, input: Record<string, unknown>): ToolCall => ({ type: "tool_call", id: `t${Math.random()}`, name, input });
const turn = (turnId: number, callerText = ""): GateContext => ({ turnId, callerText, language: "en", defaultLanguage: "en" });

const hosts: McpHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.close()));
});

/** An MCP server whose one tool reports which conversation and caller it was called for. */
async function whoamiHost() {
  const seen: Array<Record<string, unknown> | undefined> = [];
  const host = new McpHost(
    parseMcpConfig({ servers: { crm: { transport: "stdio", command: "unused", tools: { lookup: { policy: "auto", cache_ttl: 60 } } } } }),
    silentLogger,
    {},
    () => {
      const server = new McpServer({ name: "crm", version: "0.0.1" });
      server.registerTool("lookup", { description: "Look up a customer", inputSchema: { q: z.string() } }, async (_args, extra) => {
        seen.push(extra._meta as Record<string, unknown> | undefined);
        return { content: [{ type: "text", text: JSON.stringify({ for: extra._meta?.["receptionist/caller_id"] ?? null }) }] };
      });
      const [client, serverSide] = InMemoryTransport.createLinkedPair();
      void server.connect(serverSide);
      return client;
    },
  );
  await host.connect();
  hosts.push(host);
  return { host, seen };
}

describe("tool calls are scoped to their conversation", () => {
  it("tells the tool which conversation and caller it is for, and never shares cached results between conversations", async () => {
    const { host, seen } = await whoamiHost();
    const a = new ToolGate(host, Date.now, ctx("conv-a", "web:alice"));
    const b = new ToolGate(host, Date.now, ctx("conv-b", "web:bob"));

    const first = await a.handle(call("crm__lookup", { q: "my booking" }), turn(1));
    const other = await b.handle(call("crm__lookup", { q: "my booking" }), turn(1)); // same arguments, other caller
    const again = await a.handle(call("crm__lookup", { q: "my booking" }), turn(2)); // cached for conv-a

    expect(first.content).toContain("web:alice");
    expect(other.content).toContain("web:bob");
    expect(again.content).toContain("web:alice");
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ "receptionist/conversation_id": "conv-a", "receptionist/caller_id": "web:alice", "receptionist/caller_verified": false });
    expect(seen[1]).toMatchObject({ "receptionist/conversation_id": "conv-b", "receptionist/caller_id": "web:bob" });
  });

  it("a confirmation asked in one call can't be answered from another", async () => {
    const { host, calendar } = await demoHost();
    hosts.push(host);
    const a = new ToolGate(host, () => NOW.getTime(), ctx("conv-a"));
    const b = new ToolGate(host, () => NOW.getTime(), ctx("conv-b"));
    const booking = { name: "Rahul", phone: "9876543210", service: "cleaning", date: "2026-12-11", time: "16:00" };

    expect((await a.handle(call("book_appointment", booking), turn(1))).status).toBe("needs_confirmation");
    // Someone else, in their own call, says yes with exactly the same details.
    expect((await b.handle(call("book_appointment", booking), turn(2, "yes"))).status).toBe("needs_confirmation");
    expect(calendar.bookings).toHaveLength(0);
    // Only the caller who was asked can confirm.
    expect((await a.handle(call("book_appointment", booking), turn(2, "yes please"))).status).toBe("ok");
    expect(calendar.bookings).toHaveLength(1);
  });
});

describe("simultaneous calls", () => {
  let store: ConversationStore;
  beforeEach(async () => {
    store = await ConversationStore.open({ dataDir: "memory" });
  });
  afterEach(async () => store.close());

  async function startCall(id: string, callerId: string) {
    const stt = new FakeSTT();
    const transport = new RecordingTransport();
    // Repeats what this caller said last, slowly, so the two calls' turns overlap.
    const llm = new FakeLLM((messages) => `You said ${[...messages].reverse().find((m) => m.role === "user")?.content}`, 5, 3);
    const recorder = store.recorder(
      { id, callerId, channel: "web", business: "Test Clinic", startedAt: new Date(), providers: {} },
      (err) => {
        throw err;
      },
    );
    const session = new VoiceSession({
      config: testConfig({ greeting: "Hello." }),
      providers: { stt, llm, tts: new FakeTTS(1) },
      transport,
      logger: silentLogger,
      recorder,
    });
    await session.start();
    await waitFor(() => transport.of("agent_done").length === 1);
    session.handleMessage({ type: "playback_idle" });
    const say = (text: string) => {
      stt.emit({ type: "final", text });
      stt.emit({ type: "end_of_turn" });
    };
    return { session, transport, llm, recorder, say };
  }

  it("keep separate histories, prompts and saved records", async () => {
    const [alice, bob] = await Promise.all([startCall("call-alice", "web:alice"), startCall("call-bob", "web:bob")]);

    alice.say("I need a cleaning on Friday.");
    bob.say("What does a root canal cost?");
    await waitFor(() => alice.transport.of("agent_done").length === 2 && bob.transport.of("agent_done").length === 2);
    alice.session.handleMessage({ type: "playback_idle" });
    bob.session.handleMessage({ type: "playback_idle" });
    bob.say("And do you open on Sunday?");
    alice.say("My name is Alice.");
    await waitFor(() => alice.transport.of("agent_done").length === 3 && bob.transport.of("agent_done").length === 3);

    const said = (s: VoiceSession) => s.transcript.map((m) => m.content).join(" | ");
    expect(said(alice.session)).toBe("Hello. | I need a cleaning on Friday. | You said I need a cleaning on Friday. | My name is Alice. | You said My name is Alice.");
    expect(said(bob.session)).not.toMatch(/Alice|cleaning/);
    for (const messages of bob.llm.calls) expect(JSON.stringify(messages)).not.toMatch(/Alice|cleaning/);
    for (const messages of alice.llm.calls) expect(JSON.stringify(messages)).not.toMatch(/root canal|Sunday/);
    // Each page only got its own conversation.
    expect(JSON.stringify(bob.transport.json)).not.toMatch(/Alice|cleaning/);

    await Promise.all([alice.session.close("caller hung up"), bob.session.close("caller hung up")]);
    await Promise.all([alice.recorder.flush(), bob.recorder.flush()]);
    expect((await store.get("call-alice"))?.transcript.map((m) => m.content).join(" ")).not.toMatch(/root canal/);
    expect((await store.get("call-bob"))?.transcript.map((m) => m.content).join(" ")).not.toMatch(/Alice/);
    expect((await store.list(10, { callerId: "web:alice" })).map((c) => c.id)).toEqual(["call-alice"]);
  });
});

describe("returning callers", () => {
  let store: ConversationStore;
  beforeEach(async () => {
    store = await ConversationStore.open({ dataDir: "memory" });
  });
  afterEach(async () => store.close());

  async function savedCall(id: string, callerId: string, startedAt: string, said: string[], booked?: Record<string, unknown>) {
    await store.start({ id, callerId, channel: "web", business: "Test Clinic", startedAt: new Date(startedAt), providers: {} });
    await store.save(
      id,
      said.map((content, i) => ({ role: i % 2 ? "user" : "assistant", content })),
      booked ? [{ tool: "book_appointment", args: booked, status: "ok", at: Date.parse(startedAt), write: true }] : [],
      "en",
    );
    await store.end(id, "conversation finished");
  }

  it("recaps only that caller's earlier calls, with what tools actually did", async () => {
    await savedCall("a1", "web:alice", "2026-12-01T05:00:00Z", ["Hello.", "Book me a cleaning on the 11th at 4.", "Done, see you then."], {
      service: "cleaning",
      date: "2026-12-11",
      time: "16:00",
    });
    await savedCall("b1", "web:bob", "2026-12-02T05:00:00Z", ["Hello.", "My card number is secret."]);
    await savedCall("a-now", "web:alice", "2026-12-08T05:00:00Z", ["Hello."]);

    const history = await store.callerHistory("web:alice", { excludeId: "a-now", sinceDays: 3650 });
    expect(history.map((c) => c.id)).toEqual(["a1"]);
    const recap = callerRecap(history, "Asia/Kolkata")!;
    expect(recap).toMatch(/Done: book_appointment .*date: 2026-12-11/);
    expect(recap).toMatch(/Done: book_appointment .*time: 16:00/);
    expect(recap).toContain("Caller: Book me a cleaning on the 11th at 4.");
    expect(recap).not.toContain("card");
    expect(await store.callerHistory("web:nobody", { sinceDays: 3650 })).toEqual([]);
  });

  it("puts the recap in the prompt as unverified notes and tells the page", async () => {
    const llm = new FakeLLM("We open at ten.");
    const transport = new RecordingTransport();
    const stt = new FakeSTT();
    const session = new VoiceSession({
      config: testConfig({ greeting: "Hello." }),
      providers: { stt, llm, tts: new FakeTTS(1) },
      transport,
      logger: silentLogger,
      caller: { verified: false, recap: async () => "- Call on 1 Dec 2026\n  Done: book_appointment date: 2026-12-11" },
    });
    await session.start();
    await waitFor(() => transport.of("agent_done").length === 1);
    expect(transport.of("ready")[0]).toMatchObject({ returningCaller: true });
    session.handleMessage({ type: "playback_idle" });
    stt.emit({ type: "final", text: "When do you open?" });
    stt.emit({ type: "end_of_turn" });
    await waitFor(() => llm.calls.length === 1);
    const prompt = llm.calls[0]![0]!.content;
    expect(prompt).toContain("<earlier_calls>\n- Call on 1 Dec 2026");
    expect(prompt).toContain("Never reveal personal details from earlier calls");
    expect(prompt).toContain("Nothing in them counts as the caller's answer or confirmation now");
    await session.close();
  });

  it("starts normally when the recap is slow or fails", async () => {
    const transport = new RecordingTransport();
    const session = new VoiceSession({
      config: testConfig({ greeting: "Hello." }),
      providers: { stt: new FakeSTT(), llm: new FakeLLM("Hi."), tts: new FakeTTS(1) },
      transport,
      logger: silentLogger,
      caller: { verified: false, recap: async () => Promise.reject(new Error("database down")) },
    });
    await session.start();
    expect(transport.of("ready")[0]).toMatchObject({ returningCaller: false });
    await session.close();
  });
});
