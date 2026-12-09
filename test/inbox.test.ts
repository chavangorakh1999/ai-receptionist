import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { askStaffTool } from "../src/inbox/ask-staff.js";
import { registerInboxRoutes } from "../src/inbox/routes.js";
import { MessagingService } from "../src/messaging/service.js";
import type { LLMProvider, LLMStreamOptions, ToolCall } from "../src/sdk/types.js";
import { ConversationStore } from "../src/store/index.js";
import { silentLogger, testConfig, waitFor } from "./helpers.js";

/** Asks for a person when the customer says "complaint"; otherwise echoes. */
class StaffLLM implements LLMProvider {
  readonly id = "staff-llm";
  calls = 0;
  async *stream({ messages }: LLMStreamOptions): AsyncIterable<string | ToolCall> {
    this.calls++;
    const lastUserAt = messages.map((m) => m.role).lastIndexOf("user");
    const lastUser = messages[lastUserAt]?.content ?? "";
    if (messages.slice(lastUserAt).some((m) => m.role === "tool")) {
      yield "I've asked the team; someone will reply here soon.";
    } else if (/complaint/i.test(lastUser)) {
      yield { type: "tool_call", id: "s1", name: "ask_staff", input: { reason: "complaint about a bill" } };
    } else {
      yield `Agent: ${lastUser}`;
    }
  }
}

let store: ConversationStore;
const sent: Array<[string, string, string]> = [];
beforeEach(async () => {
  store = await ConversationStore.open({ dataDir: "memory" });
  sent.length = 0;
});
afterEach(async () => {
  await store.close();
});

function service(llm = new StaffLLM()) {
  const config = testConfig();
  const messaging = new MessagingService({
    config: () => config,
    llm,
    log: silentLogger,
    store,
    deliver: async (channel, to, text) => void sent.push([channel, to, text]),
  });
  return { messaging, llm };
}

describe("handing a conversation to staff", () => {
  it("the agent flags it, staff take over and reply on the channel, the agent stays quiet, then resumes", async () => {
    const { messaging, llm } = service();
    const first = await messaging.handle({ channel: "whatsapp", from: "919876543210", text: "I have a complaint about my bill" });
    expect(first?.text).toBe("I've asked the team; someone will reply here soon.");
    const id = first!.conversationId;
    await new Promise((r) => setTimeout(r, 20));
    let [row] = await store.inbox({ view: "needs_person" });
    expect(row).toMatchObject({ id, handoff: "requested", handoffReason: "complaint about a bill" });

    await messaging.staffReply(id, "Hi, this is Asha from the clinic. Let me look into it.", "Asha");
    expect(sent).toEqual([["whatsapp", "919876543210", "Hi, this is Asha from the clinic. Let me look into it."]]);
    expect(messaging.status(id)).toMatchObject({ open: true, handoff: "staff", staff: "Asha" });

    const calls = llm.calls;
    const quiet = await messaging.handle({ channel: "whatsapp", from: "919876543210", text: "Thanks, it was charged twice" });
    expect(quiet).toBeUndefined(); // nothing sent by the agent
    expect(llm.calls).toBe(calls);

    await messaging.release(id, "Asha");
    const back = await messaging.handle({ channel: "whatsapp", from: "919876543210", text: "Can I also book a cleaning?" });
    expect(back?.text).toBe("Agent: Can I also book a cleaning?");
    expect(back?.conversationId).toBe(id);

    await messaging.close();
    const saved = await store.get(id, { exact: true });
    expect(saved?.handoff).toBeUndefined();
    const said = saved!.transcript.filter((m) => m.role !== "tool" && m.content);
    expect(said.find((m) => m.name === "staff:Asha")?.content).toContain("this is Asha");
    expect(said.some((m) => m.role === "user" && m.content === "Thanks, it was charged twice")).toBe(true);
    expect(said.filter((m) => m.role === "system").map((m) => m.content)).toEqual([
      expect.stringContaining("Asha from the team took over"),
      expect.stringContaining("Asha from the team has handed the conversation back"),
    ]);
    [row] = await store.inbox({ view: "all" });
    expect(row?.lastMessage).toEqual({ role: "assistant", content: "Agent: Can I also book a cleaning?" });
  });

  it("a reply to a conversation that already ended continues with that sender, and a failed send isn't recorded", async () => {
    const { messaging } = service();
    const first = await messaging.handle({ channel: "sms", from: "+919876543210", text: "Are you open Sunday?" });
    await messaging.close(); // ended
    const { conversationId } = await messaging.staffReply(first!.conversationId, "Yes, 10 to 2.", "Ravi");
    expect(conversationId).not.toBe(first!.conversationId);
    expect(sent.at(-1)).toEqual(["sms", "+919876543210", "Yes, 10 to 2."]);

    const failing = new MessagingService({
      config: () => testConfig(),
      llm: new StaffLLM(),
      log: silentLogger,
      store,
      deliver: async () => {
        throw new Error("provider down");
      },
    });
    const c = await failing.handle({ channel: "whatsapp", from: "911111111111", text: "Hello" });
    await expect(failing.staffReply(c!.conversationId, "Hi!", "Ravi")).rejects.toThrow("provider down");
    await failing.close();
    const saved = await store.get(c!.conversationId, { exact: true });
    expect(saved!.transcript.some((m) => m.content === "Hi!")).toBe(false);
    await messaging.close();
  });

  it("calls can be flagged but not answered from the inbox", async () => {
    await store.start({ id: "CA1", callerId: "phone:+919876543210", channel: "voice", business: "Test", startedAt: new Date(), providers: {} });
    const tool = askStaffTool(store, { conversationId: "CA1", workspaceId: "default", channel: "voice", callerVerified: true });
    expect(tool.description).toMatch(/call them back/);
    await tool.run({ reason: "wants the doctor to call" });
    expect((await store.inbox({ view: "needs_person" }))[0]).toMatchObject({ id: "CA1", handoff: "requested" });
    const { messaging } = service();
    await expect(messaging.staffReply("CA1", "Hi", "Asha")).rejects.toThrow(/Calls can't be answered/);
    await messaging.release("CA1", "Asha"); // clears the flag
    expect(await store.inbox({ view: "needs_person" })).toEqual([]);
  });
});

describe("inbox HTTP", () => {
  let app: FastifyInstance;
  let messaging: MessagingService;
  beforeEach(async () => {
    app = Fastify();
    await app.register((await import("@fastify/static")).default, { root: new URL("../public", import.meta.url).pathname });
    ({ messaging } = service());
    await registerInboxRoutes(app, { store, messaging, password: "correct horse battery", log: silentLogger });
  });
  afterEach(async () => {
    await messaging.close();
    await app.close();
  });

  const login = async (password: string, name = "Asha") =>
    app.inject({ method: "POST", url: "/api/inbox/login", payload: { password, name } });

  it("needs the password, and signs staff in with a cookie", async () => {
    expect((await app.inject({ method: "GET", url: "/api/inbox/conversations" })).statusCode).toBe(401);
    expect((await login("wrong")).statusCode).toBe(401);
    expect((await login("correct horse battery", " ")).statusCode).toBe(400);
    const ok = await login("correct horse battery");
    expect(ok.statusCode).toBe(200);
    const cookie = String(ok.headers["set-cookie"]);
    expect(cookie).toMatch(/HttpOnly; SameSite=Strict/);
    const value = cookie.split(";")[0]!;
    expect((await app.inject({ method: "GET", url: "/api/inbox/me", headers: { cookie: value } })).json()).toEqual({ name: "Asha" });
    // A tampered cookie (another name, same signature) is refused.
    const [payload, mac] = value.split("=")[1]!.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString()), name: "Boss" })).toString("base64url");
    expect((await app.inject({ method: "GET", url: "/api/inbox/me", headers: { cookie: `rx_inbox=${forged}.${mac}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/inbox" })).body).toContain("Staff inbox");
  });

  it("limits password guesses", async () => {
    for (let i = 0; i < 10; i++) await login("nope");
    expect((await login("correct horse battery")).statusCode).toBe(429);
  });

  it("lists conversations, shows one, and replies as the signed-in person", async () => {
    const cookie = String((await login("correct horse battery")).headers["set-cookie"]).split(";")[0]!;
    const first = await messaging.handle({ channel: "whatsapp", from: "919876543210", text: "I have a complaint" });
    const id = first!.conversationId;
    await new Promise((r) => setTimeout(r, 20));
    const list = (await app.inject({ method: "GET", url: "/api/inbox/conversations?view=needs_person", headers: { cookie } })).json();
    expect(list.conversations).toHaveLength(1);
    expect(list.conversations[0]).toMatchObject({ id, handoff: "requested", live: true, channel: "whatsapp" });

    const reply = await app.inject({ method: "POST", url: `/api/inbox/conversations/${id}/reply`, headers: { cookie }, payload: { text: "Hello from Asha" } });
    expect(reply.json()).toEqual({ conversationId: id });
    expect(sent.at(-1)).toEqual(["whatsapp", "919876543210", "Hello from Asha"]);
    await new Promise((r) => setTimeout(r, 20));
    const detail = (await app.inject({ method: "GET", url: `/api/inbox/conversations/${id}`, headers: { cookie } })).json();
    expect(detail).toMatchObject({ handoff: "staff", staff: "Asha", canReply: true, live: true });
    expect(detail.transcript.at(-1)).toEqual({ role: "assistant", content: "Hello from Asha", staff: "Asha" });
    expect(detail.transcript.some((m: { role: string }) => m.role === "tool")).toBe(false);

    expect((await app.inject({ method: "POST", url: `/api/inbox/conversations/nope/reply`, headers: { cookie }, payload: { text: "x" } })).statusCode).toBe(404);
  });
});
