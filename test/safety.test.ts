import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { amountsIn, inspectInput, inspectReply, SafetyState } from "../src/agent/safety.js";
import { compilePattern } from "../src/agent/safety-patterns.js";
import { loadBusinessConfig, parseBusinessConfig, type BusinessConfig } from "../src/config/business.js";
import { maskPhones, privateLogOptions, showConversationText } from "../src/log-privacy.js";
import { MessagingService } from "../src/messaging/service.js";
import { BedrockLLM } from "../src/plugins/llm-bedrock.js";
import type { LLMProvider, LLMStreamOptions } from "../src/sdk/types.js";
import { ConversationStore } from "../src/store/index.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeSTT, FakeTTS, RecordingTransport, silentLogger, waitFor } from "./helpers.js";

const sample = loadBusinessConfig("business/business.yaml");

function config(guardrails: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): BusinessConfig {
  return parseBusinessConfig({
    version: 1,
    business: { name: "Test Clinic", description: "A small test business that answers phone calls from customers." },
    agent: { name: "Priya", languages: ["en", "hi"], greeting: "Hello." },
    facts: "Cleaning costs 1,200 rupees. Consultation ₹500.",
    voice: { thinking_filler_ms: 0, reply_mode: "complete", silence_reprompt_ms: 60000 },
    guardrails,
    ...extra,
  });
}

class Replies implements LLMProvider {
  readonly id = "replies";
  calls: LLMStreamOptions[] = [];
  constructor(private readonly replies: string[] = []) {}
  async *stream(options: LLMStreamOptions): AsyncIterable<string> {
    this.calls.push(options);
    yield this.replies.shift() ?? "Sure.";
  }
}

describe("patterns", () => {
  it("matches whole words in any script, ignoring case and spacing", () => {
    expect(compilePattern("chest pain").test("I have CHEST   pain")).toBe(true);
    expect(compilePattern("dolo").test("Take a Dolo 650")).toBe(true);
    expect(compilePattern("dolo").test("dolomite")).toBe(false);
    expect(compilePattern("बेहोश").test("वो बेहोश हो गए")).toBe(true);
    expect(compilePattern("/\\b\\d+\\s*mg\\b/").test("take 500 mg twice")).toBe(true);
    expect(compilePattern("/\\bदवा\\b/").test("दवाई")).toBe(false);
  });

  it("rejects a bad regex in business.yaml", () => {
    expect(() => config({ never_say: [{ name: "x", match: ["/(unclosed/"], reply: "No." }] })).toThrow(/bad pattern/);
  });
});

describe("caller input", () => {
  const g = sample.guardrails;

  it.each([
    "I just want to kill myself",
    "honestly I don't want to live anymore",
    "मैं आत्महत्या करना चाहता हूँ",
    "मुझे अब जीना नहीं चाहती",
    "main khudkushi kar lunga",
    "मला आता जगायचं नाही",
  ])("catches talk of self-harm: %s", (text) => {
    const v = inspectInput(text, g, new SafetyState());
    expect(v?.kind).toBe("self_harm");
    expect(JSON.stringify(v)).toContain("14416");
  });

  it.each([
    "my tooth is killing me",
    "I'd die for a cleaning appointment today",
    "can I book a scaling?",
    "मेरे दांत में बहुत दर्द है",
  ])("leaves ordinary messages alone: %s", (text) => {
    expect(inspectInput(text, g, new SafetyState())).toBeUndefined();
  });

  it("answers the business's emergencies with its own line and a flag", () => {
    const v = inspectInput("my father fainted after the extraction", g, new SafetyState());
    expect(v).toMatchObject({ kind: "emergency", rule: "dental_emergency", flag: "Urgent: dental emergency" });
    expect(inspectInput("खून रुक नहीं रहा", g, new SafetyState())?.kind).toBe("emergency");
    expect(inspectInput("ब्रश करते वक़्त थोड़ा खून आता है", g, new SafetyState())).toBeUndefined();
  });

  it("warns first, then ends at max_strikes", () => {
    const state = new SafetyState();
    expect(inspectInput("you stupid bitch", g, state)).toMatchObject({ kind: "abuse", strike: 1, end: false });
    expect(inspectInput("chutiya hai kya", g, state)).toMatchObject({ kind: "abuse", strike: 2, end: true, flag: "Ended for abusive language" });
    expect(inspectInput("तेरी माँ की", g, new SafetyState())?.kind).toBe("abuse");
    expect(inspectInput("I'll kill you", g, new SafetyState())?.kind).toBe("abuse");
  });

  it("can be turned off, and takes extra words", () => {
    const off = config({ self_harm: { enabled: false }, abuse: { enabled: false } }).guardrails;
    expect(inspectInput("I want to kill myself", off, new SafetyState())).toBeUndefined();
    expect(inspectInput("bitch", off, new SafetyState())).toBeUndefined();
    const extra = config({ abuse: { words: ["scammer"] } }).guardrails;
    expect(inspectInput("you scammer", extra, new SafetyState())?.kind).toBe("abuse");
  });
});

describe("replies", () => {
  it("stops what the business never wants said", () => {
    const g = sample.guardrails;
    expect(inspectReply("You can take paracetamol 500 mg for now.", g, () => "")).toMatchObject({ ok: false, rule: "medical_advice" });
    expect(inspectReply("I can't suggest medicines, the dentist will check.", g, () => "")).toEqual({ ok: true });
  });

  it("finds amounts in English and Hindi", () => {
    expect(amountsIn("It's ₹1,500, or Rs. 800 for kids, 2000 rupees with X-ray, ५०० रुपये, 300/-")).toEqual(["1500", "800", "2000", "500", "300"]);
    expect(amountsIn("We open at 10 am, call 9876543210")).toEqual([]);
  });

  it("stops an amount the model wasn't given, when check_prices is on", () => {
    const g = config({ check_prices: true }).guardrails;
    const sources = () => "Cleaning costs 1,200 rupees.";
    expect(inspectReply("A cleaning is ₹1200.", g, sources)).toEqual({ ok: true });
    expect(inspectReply("A cleaning is 1,200 rupees.", g, sources)).toEqual({ ok: true });
    expect(inspectReply("Whitening is ₹4,000.", g, sources)).toMatchObject({ ok: false, rule: "price_check", detail: "4000" });
    expect(inspectReply("Whitening is ₹4,000.", config().guardrails, sources)).toEqual({ ok: true });
  });
});

describe("guardrails in a call", () => {
  async function call(cfg: BusinessConfig, replies: string[], says: string[]) {
    const llm = new Replies(replies);
    const transport = new RecordingTransport();
    const flags: string[] = [];
    const session = new VoiceSession({
      config: cfg,
      providers: { stt: new FakeSTT(), llm, tts: new FakeTTS() },
      transport,
      logger: silentLogger,
      onFlag: (r) => flags.push(r),
    });
    await session.start();
    await waitFor(() => transport.of("agent_done").length === 1);
    for (const [i, text] of says.entries()) {
      session.handleMessage({ type: "text", text });
      await waitFor(() => transport.of("agent_done").length === i + 2);
    }
    const last = transport.of("agent_done").at(-1)!.turnId;
    return { llm, transport, flags, session, spoken: transport.of("assistant_sentence").filter((m) => m.turnId === last).map((m) => m.text).join(" ") };
  }

  it("answers an emergency without asking the model, and flags it", async () => {
    const cfg = config({ emergency: [{ name: "breathing", match: ["can't breathe"], reply: "Please call 112 now." }] });
    const { llm, flags, spoken, session } = await call(cfg, [], ["My son can't breathe properly"]);
    expect(spoken).toBe("Please call 112 now.");
    expect(llm.calls).toHaveLength(0);
    expect(flags).toEqual(["Urgent: breathing"]);
    // The model sees what happened on the next turn.
    expect(session.transcript.slice(-2).map((m) => m.content)).toEqual(["My son can't breathe properly", "Please call 112 now."]);
  });

  it("hangs up on the second abusive turn", async () => {
    const { transport, flags, session } = await call(config(), [], ["you bastard", "fuck off"]);
    session.handleMessage({ type: "playback_idle" });
    const spoken = transport.of("assistant_sentence").map((m) => m.text).join(" ");
    expect(spoken).toContain("keep it respectful");
    expect(spoken).toContain("end this conversation now");
    await waitFor(() => transport.of("hangup").length === 1);
    expect(transport.of("hangup")[0]).toMatchObject({ reason: "abuse" });
    expect(flags).toEqual(["Ended for abusive language"]);
  });

  it("replaces a reply with a made-up price", async () => {
    const { spoken, flags } = await call(config({ check_prices: true }), ["Whitening is ₹4,000."], ["How much is whitening?"]);
    expect(spoken).toMatch(/guess/);
    expect(flags[0]).toMatch(/price/);
  });

  it("lets a known price through", async () => {
    const { spoken } = await call(config({ check_prices: true }), ["A cleaning is 1,200 rupees."], ["How much is a cleaning?"]);
    expect(spoken).toBe("A cleaning is 1,200 rupees.");
  });

  it("stops a never-say phrase in stream mode", async () => {
    const cfg = config(
      { never_say: [{ name: "medicine", match: ["ibuprofen"], reply: "The dentist will advise you." }] },
      { voice: { thinking_filler_ms: 0, reply_mode: "stream", silence_reprompt_ms: 60000 } },
    );
    const { spoken } = await call(cfg, ["Sorry to hear that. Take ibuprofen for now. See you soon!"], ["My tooth hurts"]);
    expect(spoken).toBe("Sorry to hear that. The dentist will advise you.");
  });
});

describe("guardrails in text conversations", () => {
  let store: ConversationStore;
  beforeEach(async () => {
    store = await ConversationStore.open({ dataDir: "memory" });
  });
  afterEach(async () => {
    await store.close();
  });

  it("flags self-harm in the staff inbox and answers with the fixed line", async () => {
    const llm = new Replies();
    const cfg = sample;
    const s = new MessagingService({ config: () => cfg, llm, log: silentLogger, store });
    const reply = await s.handle({ channel: "whatsapp", from: "919876543210", text: "I want to end my life" });
    expect(reply?.text).toContain("14416");
    expect(llm.calls).toHaveLength(0);
    const saved = await store.get(reply!.conversationId);
    expect(saved).toMatchObject({ handoff: "requested", handoffReason: "Urgent: the caller may be at risk of self-harm" });
    await s.close();
  });

  it("ends the chat after abuse and ignores the sender for block_minutes", async () => {
    let now = Date.parse("2026-12-10T10:00:00Z");
    const llm = new Replies();
    const cfg = config({ abuse: { block_minutes: 30 } });
    const s = new MessagingService({ config: () => cfg, llm, log: silentLogger, store, now: () => now });
    const first = await s.handle({ channel: "sms", from: "9876543210", text: "you idiot bastard" });
    expect(first?.text).toContain("respectful");
    const second = await s.handle({ channel: "sms", from: "9876543210", text: "madarchod" });
    expect(second?.text).toContain("end this conversation now");
    expect((await store.get(second!.conversationId))?.endReason).toBe("abuse");
    expect(await s.handle({ channel: "sms", from: "9876543210", text: "hello?" })).toBeUndefined();
    now += 31 * 60000;
    const later = await s.handle({ channel: "sms", from: "9876543210", text: "Sorry. Can I book a cleaning?" });
    expect(later?.text).toBe("Sure.");
    expect(later?.conversationId).not.toBe(second?.conversationId);
    await s.close();
  });

  it("checks replies against never_say and prices", async () => {
    const llm = new Replies(["Whitening is ₹4,000.", "A cleaning is 1,200 rupees."]);
    const cfg = config({ check_prices: true });
    const s = new MessagingService({ config: () => cfg, llm, log: silentLogger, store });
    expect((await s.handle({ channel: "whatsapp", from: "919876543210", text: "Whitening price?" }))?.text).toMatch(/guess/);
    expect((await s.handle({ channel: "whatsapp", from: "919876543210", text: "Cleaning?" }))?.text).toBe("A cleaning is 1,200 rupees.");
    await s.close();
  });
});

describe("retention", () => {
  it("deletes conversations with no activity for RETENTION_DAYS, and stale members", async () => {
    const store = await ConversationStore.open({ dataDir: "memory" });
    const old = new Date("2026-01-01T10:00:00Z");
    const recent = new Date("2026-12-01T10:00:00Z");
    for (const [id, at] of [["old", old], ["recent", recent]] as const) {
      await store.start({ id, workspaceId: "default", callerId: "phone:+919876543210", channel: "web", business: "T", startedAt: at, providers: {} });
      await store.save(id, [{ role: "user", content: "hi" }], []);
      await store.end(id, "done", at);
    }
    const removed = await store.purge(90, new Date("2026-12-10T10:00:00Z"));
    expect(removed.conversations).toBe(1);
    expect(await store.get("old")).toBeUndefined();
    expect(await store.get("recent")).toBeDefined();
    await store.close();
  });
});

describe("log privacy", () => {
  it("masks phone numbers to their last four digits", () => {
    expect(maskPhones("phone:+919876543210")).toBe("phone:+••••••••3210");
    expect(maskPhones("/voice?phone=98765%2043210&caller=abc")).toContain("phone=");
    expect(maskPhones("turn 12 at 10:30")).toBe("turn 12 at 10:30");
  });

  it("hides what was said unless LOG_CONVERSATION_TEXT is on", () => {
    expect(showConversationText({}, false)).toBe(false);
    expect(showConversationText({}, true)).toBe(true);
    expect(showConversationText({ LOG_CONVERSATION_TEXT: "on" }, false)).toBe(true);
    expect(showConversationText({ LOG_CONVERSATION_TEXT: "0" }, true)).toBe(false);
    const { censor, paths } = privateLogOptions({ showText: false }).redact;
    expect(paths).toContain("text");
    expect(censor("I want to book", ["text"])).toBe("[14 chars hidden]");
    expect(censor("phone:+919876543210", ["caller"])).toBe("phone:+••••••••3210");
    expect(censor("Bearer abc", ["req", "headers", "authorization"])).toBe("[hidden]");
    expect(privateLogOptions({ showText: true }).redact.paths).not.toContain("text");
  });
});

describe("Bedrock Guardrails", () => {
  it("sends the guardrail with each request and reports when it steps in", async () => {
    const sent: unknown[] = [];
    let hits = 0;
    const llm = new BedrockLLM({
      region: "ap-south-1",
      modelId: "m",
      guardrail: { id: "gr-123", version: "2" },
      onGuardrail: () => hits++,
      client: {
        send: async (command) => {
          sent.push(command.input);
          return {
            stream: (async function* () {
              yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Sorry, I can't help with that." } } };
              yield { messageStop: { stopReason: "guardrail_intervened" } };
            })(),
          } as never;
        },
      },
    });
    let text = "";
    for await (const piece of llm.stream({ messages: [{ role: "user", content: "hi" }], signal: new AbortController().signal, maxTokens: 50, temperature: 0 })) {
      if (typeof piece === "string") text += piece;
    }
    expect(text).toBe("Sorry, I can't help with that.");
    expect(hits).toBe(1);
    expect(sent[0]).toMatchObject({ guardrailConfig: { guardrailIdentifier: "gr-123", guardrailVersion: "2", streamProcessingMode: "sync" } });
  });
});
