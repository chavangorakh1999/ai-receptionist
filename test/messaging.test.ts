import { createHmac } from "node:crypto";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildMessageSystemPrompt } from "../src/config/prompt-text.js";
import type { McpHost } from "../src/mcp/host.js";
import { registerMessagingRoutes, twilioSignature } from "../src/messaging/http.js";
import { MessagingService } from "../src/messaging/service.js";
import type { ChatMessage, LLMProvider, LLMStreamOptions, ToolCall } from "../src/sdk/types.js";
import { ConversationStore } from "../src/store/index.js";
import { silentLogger, testConfig } from "./helpers.js";
import { demoHost, NOW } from "./mcp-helpers.js";

type Step = (messages: ChatMessage[], options: LLMStreamOptions) => Array<string | ToolCall>;

/** Answers with scripted steps; when the script runs out, repeats the last thing the sender wrote. */
class ScriptLLM implements LLMProvider {
  readonly id = "script";
  calls: LLMStreamOptions[] = [];
  constructor(private readonly steps: Step[] = []) {}
  async *stream(options: LLMStreamOptions): AsyncIterable<string | ToolCall> {
    this.calls.push(options);
    const step = this.steps.shift();
    const pieces = step ? step(options.messages, options) : [`You said: ${[...options.messages].reverse().find((m) => m.role === "user")?.content}`];
    for (const p of pieces) yield p;
  }
}

const tool = (name: string, input: Record<string, unknown>): ToolCall => ({ type: "tool_call", id: `t${Math.random()}`, name, input });
const booking = { name: "Rahul", phone: "9876543210", service: "cleaning", date: "2026-12-11", time: "16:00" };

let store: ConversationStore;
let host: McpHost | undefined;
beforeEach(async () => {
  store = await ConversationStore.open({ dataDir: "memory" });
});
afterEach(async () => {
  await host?.close();
  host = undefined;
  await store.close();
});

function service(llm: LLMProvider, extra: Partial<ConstructorParameters<typeof MessagingService>[0]> = {}) {
  const config = testConfig();
  return new MessagingService({ config: () => config, llm, log: silentLogger, store, ...extra });
}

describe("text conversations", () => {
  it("keeps one conversation per number, whatever format the number comes in", async () => {
    const llm = new ScriptLLM();
    const s = service(llm);
    const a = await s.handle({ channel: "whatsapp", from: "919876543210", text: "Hi, are you open today?" });
    const b = await s.handle({ channel: "whatsapp", from: "+91 98765 43210", text: "And tomorrow?" });
    const other = await s.handle({ channel: "whatsapp", from: "911111111111", text: "Price of a cleaning?" });
    expect(a?.conversationId).toBe(b?.conversationId);
    expect(other?.conversationId).not.toBe(a?.conversationId);
    // The second message sees the first; the other number sees nothing of either.
    expect(JSON.stringify(llm.calls[1]!.messages)).toContain("are you open today");
    expect(JSON.stringify(llm.calls[2]!.messages)).not.toMatch(/open today|tomorrow/);
    await s.close();
    const saved = await store.list(10, { callerId: "phone:+919876543210" });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ channel: "whatsapp", messages: 4, endReason: "server stopped" });
  });

  it("starts a new conversation after session_minutes, with notes from the last one", async () => {
    let now = NOW.getTime();
    const llm = new ScriptLLM();
    const s = service(llm, { now: () => now });
    const first = await s.handle({ channel: "sms", from: "9876543210", text: "Do you do braces?" });
    now += 31 * 60000;
    const second = await s.handle({ channel: "sms", from: "9876543210", text: "Hi again" });
    expect(second?.conversationId).not.toBe(first?.conversationId);
    expect((await store.get(first!.conversationId))?.endReason).toBe("inactive");
    const prompt = llm.calls[1]!.messages[0]!.content;
    expect(prompt).toContain("<earlier_calls>");
    expect(prompt).toMatch(/SMS on .*\n.*\n.*Caller: Do you do braces\?/);
    await s.close();
  });

  it("books only after the sender confirms in a later message, with the details on their own lines", async () => {
    const demo = await demoHost();
    host = demo.host;
    const llm = new ScriptLLM([
      () => [tool("book_appointment", booking)],
      () => [tool("book_appointment", booking)],
      () => ["Done! You're booked.\n*Date:* Fri, 11 Dec\n*Time:* 4:00 pm"],
    ]);
    const s = service(llm, { mcpHost: demo.host, now: () => NOW.getTime() });
    const ask = await s.handle({ channel: "whatsapp", from: "9876543210", text: "Book a cleaning tomorrow 4pm, I'm Rahul" });
    expect(ask?.text).toContain("Shall I book it?");
    expect(ask?.tools).toEqual([{ name: "book_appointment", status: "needs_confirmation" }]);
    expect(demo.calendar.bookings).toHaveLength(0);

    const done = await s.handle({ channel: "whatsapp", from: "9876543210", text: "yes" });
    expect(done?.tools).toEqual([{ name: "book_appointment", status: "ok" }]);
    expect(done?.text).toBe("Done! You're booked.\n*Date:* Fri, 11 Dec\n*Time:* 4:00 pm");
    expect(demo.calendar.bookings).toHaveLength(1);
    await s.close();
  });

  it("never sends a claim no tool backs", async () => {
    const llm = new ScriptLLM([() => ["Your order has been placed!"], () => ["Your order has been placed, really."]]);
    const s = service(llm);
    const answer = await s.handle({ channel: "chat", from: "web-user-1", text: "Order two pizzas" });
    expect(answer?.text).toBe("Sorry, I can't confirm that from here. I'll have our staff check it and call you back.");
    await s.close();
  });

  it("replies with the error line when the model fails, and ignores floods", async () => {
    const broken: LLMProvider = {
      id: "broken",
      // eslint-disable-next-line require-yield
      async *stream() {
        throw new Error("model down");
      },
    };
    const s = service(broken, { rateLimit: 2 });
    expect((await s.handle({ channel: "sms", from: "9876543210", text: "hello" }))?.text).toContain("something went wrong");
    await s.handle({ channel: "sms", from: "9876543210", text: "hello?" });
    expect(await s.handle({ channel: "sms", from: "9876543210", text: "hello??" })).toBeUndefined();
    await s.close();
  });
});

describe("message prompts", () => {
  it("formats per channel and adds the business's channel instructions", () => {
    const config = { ...testConfig(), channels: { whatsapp: "Always end a confirmation with our address." } };
    const wa = buildMessageSystemPrompt(config, "whatsapp");
    expect(wa).toContain("*Date:* Fri, 11 Dec");
    expect(wa).toContain("# WhatsApp instructions from Test Clinic\nFollow these on this channel, on top of the instructions above.\nAlways end a confirmation with our address.");
    const sms = buildMessageSystemPrompt(config, "sms");
    expect(sms).toContain("Plain text only");
    expect(sms).not.toContain("Always end a confirmation with our address.");
    expect(wa).not.toMatch(/\[\[END_CALL\]\]|\[\[CHECK\]\]|live phone call/);
  });
});

describe("channel webhooks", () => {
  const env = {
    MESSAGES_API_KEY: "secret-key",
    WHATSAPP_ACCESS_TOKEN: "wa-token",
    WHATSAPP_PHONE_NUMBER_ID: "12345",
    WHATSAPP_APP_SECRET: "app-secret",
    WHATSAPP_VERIFY_TOKEN: "verify-me",
    TWILIO_AUTH_TOKEN: "twilio-token",
    PUBLIC_URL: "https://receptionist.example.com",
  };

  async function app(sent: Array<{ url: string; body: { to: string; text: { body: string } } }> = []) {
    const s = service(new ScriptLLM());
    const server = Fastify();
    const fakeFetch = (async (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await registerMessagingRoutes(server, s, { env, log: silentLogger, fetch: fakeFetch });
    return { server, s, sent };
  }

  it("messages API needs the key and returns the reply", async () => {
    const { server, s } = await app();
    const denied = await server.inject({ method: "POST", url: "/api/messages", payload: { from: "9876543210", text: "hi" } });
    expect(denied.statusCode).toBe(401);
    const ok = await server.inject({
      method: "POST",
      url: "/api/messages",
      headers: { authorization: "Bearer secret-key" },
      payload: { from: "9876543210", text: "hi" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ reply: "You said: hi" });
    await s.close();
  });

  it("WhatsApp: verifies the webhook, rejects bad signatures, answers each message once", async () => {
    const { server, s, sent } = await app();
    const verify = await server.inject({ method: "GET", url: "/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42" });
    expect(verify.body).toBe("42");
    expect((await server.inject({ method: "GET", url: "/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42" })).statusCode).toBe(403);

    const body = JSON.stringify({
      entry: [{ changes: [{ value: { messages: [{ id: "wamid.1", from: "919876543210", type: "text", text: { body: "Open on Sunday?" } }] } }] }],
    });
    const sign = (b: string) => `sha256=${createHmac("sha256", "app-secret").update(b).digest("hex")}`;
    const bad = await server.inject({ method: "POST", url: "/webhooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=00" }, payload: body });
    expect(bad.statusCode).toBe(401);
    for (let i = 0; i < 2; i++) {
      const res = await server.inject({ method: "POST", url: "/webhooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": sign(body) }, payload: body });
      expect(res.statusCode).toBe(200);
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://graph.facebook.com/v23.0/12345/messages");
    expect(sent[0]!.body).toMatchObject({ to: "919876543210", text: { body: "You said: Open on Sunday?" } });

    const voiceNote = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: "wamid.2", from: "919876543210", type: "audio" }] } }] }] });
    await server.inject({ method: "POST", url: "/webhooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": sign(voiceNote) }, payload: voiceNote });
    await new Promise((r) => setTimeout(r, 50));
    expect(sent[1]!.body.text.body).toContain("only read text messages");
    await s.close();
  });

  it("Twilio: checks the signature and replies in TwiML, on SMS or WhatsApp", async () => {
    const { server, s } = await app();
    const params = { From: "whatsapp:+919876543210", Body: "Price of <cleaning> & polish?", NumMedia: "0" };
    const form = new URLSearchParams(params).toString();
    const signature = twilioSignature("twilio-token", "https://receptionist.example.com/webhooks/twilio", params);
    const bad = await server.inject({ method: "POST", url: "/webhooks/twilio", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": "nope" }, payload: form });
    expect(bad.statusCode).toBe(403);
    const ok = await server.inject({ method: "POST", url: "/webhooks/twilio", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, payload: form });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Message>You said: Price of &lt;cleaning&gt; &amp; polish?</Message></Response>');
    await s.close();
    expect((await store.list(5))[0]).toMatchObject({ channel: "whatsapp", callerId: "phone:+919876543210" });
  });
});
