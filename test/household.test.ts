import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callerNotes } from "../src/agent/caller-context.js";
import { buildVoiceSystemPrompt } from "../src/config/business.js";
import { callerFor, normalizePhone } from "../src/identity/phone.js";
import { identifyCallerTool } from "../src/identity/tool.js";
import { ToolGate } from "../src/mcp/gate.js";
import { ToolSet } from "../src/mcp/toolset.js";
import type { LLMProvider, LLMStreamOptions, ToolCall } from "../src/sdk/types.js";
import { ConversationStore } from "../src/store/index.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeSTT, FakeTTS, RecordingTransport, silentLogger, testConfig, waitFor } from "./helpers.js";

describe("phone numbers", () => {
  it("normalises the forms a call, a WhatsApp message and a person would use to one number", () => {
    for (const raw of ["9876543210", "09876543210", "+91 98765 43210", "0091-98765-43210", "tel:+919876543210", "919876543210@s.whatsapp.net"]) {
      expect(normalizePhone(raw), raw).toBe("+919876543210");
    }
    expect(normalizePhone("2025550123", "1")).toBe("+12025550123");
    expect(normalizePhone("12345")).toBeUndefined();
    expect(normalizePhone("not a number")).toBeUndefined();
  });

  it("gives a call and a WhatsApp chat from one number the same verified caller id", () => {
    expect(callerFor("voice", { phone: "+91 98765 43210" })).toEqual({ callerId: "phone:+919876543210", callerVerified: true });
    expect(callerFor("whatsapp", { phone: "919876543210@s.whatsapp.net" })).toEqual({ callerId: "phone:+919876543210", callerVerified: true });
    // Typed on the test page: the same id, trusted only when the server is local.
    expect(callerFor("web", { phone: "9876543210" })).toEqual({ callerId: "phone:+919876543210", callerVerified: false });
    expect(callerFor("web", { phone: "9876543210" }, { trustPhone: true }).callerVerified).toBe(true);
    expect(callerFor("web", { browserId: "abcdef12-3456" })).toEqual({ callerId: "web:abcdef12-3456", callerVerified: false });
    expect(callerFor("web", { browserId: "x" })).toEqual({ callerVerified: false });
  });
});

describe("several people on one number", () => {
  let store: ConversationStore;
  beforeEach(async () => {
    store = await ConversationStore.open({ dataDir: "memory" });
  });
  afterEach(async () => store.close());

  const PHONE = "phone:+919876543210";
  const conversation = (id: string, channel: string, startedAt: string, callerId = PHONE) =>
    store.start({ id, callerId, channel, business: "Test Clinic", startedAt: new Date(startedAt), providers: {} });

  it("keeps each member apart, matches a fuller name to the same person, and never touches another number", async () => {
    await conversation("c1", "voice", "2026-12-01T05:00:00Z");
    await conversation("c2", "whatsapp", "2026-12-02T05:00:00Z");
    await conversation("c3", "voice", "2026-12-03T05:00:00Z");
    await conversation("other", "voice", "2026-12-03T06:00:00Z", "phone:+911111111111");

    const rahul = await store.identifyMember("c1", PHONE, "Rahul");
    expect(rahul.isNew).toBe(true);
    const mother = await store.identifyMember("c2", PHONE, "Sunita", { relation: "Rahul's mother" });
    expect(mother.isNew).toBe(true);
    const again = await store.identifyMember("c3", PHONE, "  rahul   SHARMA ");
    expect(again).toMatchObject({ isNew: false, member: { id: rahul.member.id, name: "rahul SHARMA", calls: 2 } });
    // Someone on another number with the same name is another person.
    const namesake = await store.identifyMember("other", "phone:+911111111111", "Rahul");
    expect(namesake.isNew).toBe(true);
    expect(namesake.member.id).not.toBe(rahul.member.id);
    // A conversation can't be pinned to a member of a different number.
    await expect(store.identifyMember("other", PHONE, "Sunita")).rejects.toThrow("not with this caller");
    expect((await store.get("other"))?.memberName).toBe("Rahul");

    const members = await store.members(PHONE);
    expect(members.map((m) => [m.name, m.relation, m.calls])).toEqual([
      ["rahul SHARMA", undefined, 2],
      ["Sunita", "Rahul's mother", 1],
    ]);
    expect((await store.get("c2"))?.memberName).toBe("Sunita");
  });

  it("tells the agent who is on the number and labels each earlier call or chat with its person and channel", async () => {
    await conversation("c1", "voice", "2026-12-01T05:00:00Z");
    await store.save("c1", [{ role: "assistant", content: "Hello." }, { role: "user", content: "I'm Rahul, my tooth hurts." }], []);
    await store.identifyMember("c1", PHONE, "Rahul");
    await conversation("c2", "whatsapp", "2026-12-02T05:00:00Z");
    await store.save("c2", [{ role: "user", content: "Is the clinic open Sunday?" }], []);
    await store.identifyMember("c2", PHONE, "Sunita", { relation: "Rahul's mother" });
    await conversation("c3", "voice", "2026-12-03T05:00:00Z");
    await store.save("c3", [{ role: "user", content: "What time do you close?" }], []);

    const notes = callerNotes(await store.members(PHONE), await store.callerHistory(PHONE, { sinceDays: 3650, limit: 4 }), "Asia/Kolkata")!;
    expect(notes).toContain("People known on this number:\n- Sunita (Rahul's mother): 1 conversation");
    expect(notes).toContain("- Rahul: 1 conversation");
    expect(notes).toMatch(/- Call on 3 Dec 2026.*, they didn't say who/);
    expect(notes).toMatch(/- WhatsApp chat on 2 Dec 2026.*, with Sunita/);
    expect(notes).toMatch(/- Call on 1 Dec 2026.*, with Rahul/);

    const prompt = buildVoiceSystemPrompt(testConfig(), new Date(), { caller: { recap: notes, verified: true } });
    expect(prompt).toContain("the number tells you the household, not the person");
    expect(prompt).toContain("call identify_caller");
    expect(prompt).toContain("Share details from earlier conversations only with the person they are about");
    expect(prompt).not.toContain("Never reveal personal details"); // that rule is for unverified browser ids
  });

  it("identify_caller records the speaker in the middle of a call, without a \"let me check\"", async () => {
    await conversation("live", "voice", "2026-12-08T05:00:00Z");
    await store.identifyMember("live", PHONE, "Sunita"); // known from an earlier call (re-pointed below)
    const context = { conversationId: "live", workspaceId: "default", channel: "voice", callerId: PHONE, callerVerified: true };
    const gate = new ToolGate(new ToolSet(undefined, [identifyCallerTool(store, context)]), Date.now, context);
    expect(gate.hasTools).toBe(true);
    expect(gate.hasBusinessTools).toBe(false);

    const said: string[] = [];
    class NamingLLM implements LLMProvider {
      readonly id = "naming";
      round = 0;
      async *stream(_o: LLMStreamOptions): AsyncIterable<string | ToolCall> {
        this.round++;
        if (this.round === 1) yield { type: "tool_call", id: "t1", name: "identify_caller", input: { name: "Rahul" } };
        else yield "Hi Rahul, how can I help?";
      }
    }
    const stt = new FakeSTT();
    const transport = new RecordingTransport();
    const session = new VoiceSession({
      config: testConfig({ greeting: "Hello." }),
      providers: { stt, llm: new NamingLLM(), tts: new FakeTTS(1) },
      transport,
      logger: silentLogger,
      tools: gate,
    });
    await session.start();
    await waitFor(() => transport.of("agent_done").length === 1);
    session.handleMessage({ type: "playback_idle" });
    stt.emit({ type: "final", text: "Hi, this is Rahul." });
    stt.emit({ type: "end_of_turn" });
    await waitFor(() => transport.of("agent_done").length === 2);
    for (const m of transport.of("assistant_sentence")) said.push(m.text);
    expect(said.join(" ")).not.toMatch(/check/i);
    expect(transport.of("tool")[0]).toMatchObject({ name: "identify_caller", status: "ok" });
    expect((await store.get("live"))?.memberName).toBe("Rahul");
    expect((await store.members(PHONE)).map((m) => m.name).sort()).toEqual(["Rahul", "Sunita"]);
    await session.close();
  });
});
