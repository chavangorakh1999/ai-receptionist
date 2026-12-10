import { describe, expect, it } from "vitest";
import { ThinkingFilter, withoutThinking } from "../src/agent/thinking.js";
import { buildVoiceSystemPrompt } from "../src/config/business.js";
import { buildMessageSystemPrompt } from "../src/config/prompt-text.js";
import type { LLMProvider, ToolCall } from "../src/sdk/types.js";
import { normalizePhone } from "../examples/demo-calendar/calendar.js";
import { testConfig } from "./helpers.js";

const run = (pieces: string[]) => {
  const f = new ThinkingFilter();
  return pieces.map((p) => f.push(p)).join("") + f.flush();
};

describe("reasoning is never spoken or sent", () => {
  it("removes a <thinking> block, also when its tags arrive in pieces", () => {
    const reply = "<thinking>The phone number did not match the format. I need to ask again.</thinking> माफ़ करें, नंबर दोबारा बताएँगे?";
    expect(run([reply]).trim()).toBe("माफ़ करें, नंबर दोबारा बताएँगे?");
    // Every way of cutting it into two deltas.
    for (let i = 1; i < reply.length; i++) expect(run([reply.slice(0, i), reply.slice(i)]).trim()).toBe("माफ़ करें, नंबर दोबारा बताएँगे?");
    // One character at a time.
    expect(run([...reply]).trim()).toBe("माफ़ करें, नंबर दोबारा बताएँगे?");
  });

  it("handles <think>, upper case, text on both sides, and an unfinished thought", () => {
    expect(run(["Sure. <THINK>hmm</THINK>We open at ten."])).toBe("Sure. We open at ten.");
    expect(run(["Okay.<thinking>still going"])).toBe("Okay.");
    expect(run(["leftover</thinking>Hello"])).toBe("leftoverHello");
  });

  it("leaves ordinary text alone, a stray < included", () => {
    expect(run(["Kids under 5 ", "<", " free, adults ", "₹500."])).toBe("Kids under 5 < free, adults ₹500.");
    expect(run(["See <b>this</b>"])).toBe("See <b>this</b>");
  });

  it("wraps a provider and passes tool calls through", async () => {
    const call: ToolCall = { type: "tool_call", id: "1", name: "create_booking", input: {} };
    const inner: LLMProvider = {
      id: "nova",
      async *stream() {
        yield "<thin";
        yield "king>I should book it.</thinking>";
        yield call;
        yield " Done checking.";
      },
    };
    const out: Array<string | ToolCall> = [];
    for await (const p of withoutThinking(inner).stream({ messages: [], signal: new AbortController().signal })) out.push(p);
    expect(out.filter((p) => typeof p === "string").join("")).toBe(" Done checking.");
    expect(out).toContainEqual(call);
  });
});

describe("the demo calendar talks like a front desk", () => {
  it("says when the times are for another day, skips lunch, and suggests three spread-out times", async () => {
    const { createDemoCalendar } = await import("../examples/demo-calendar/calendar.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { server } = createDemoCalendar({ now: () => new Date("2026-12-10T13:31:00Z") }); // 7:01 pm in India
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(b);
    const data = JSON.parse(((await client.callTool({ name: "find_slots", arguments: {} })).content as Array<{ text: string }>)[0]!.text);
    expect(data.day).toBe("tomorrow, Friday 11 December");
    expect(data.note).toMatch(/No free times left today/);
    expect(data.suggested.length).toBeLessThanOrEqual(3);
    expect(data.free_slots.some((t: string) => t >= "13:30" && t < "14:30")).toBe(false);
    await client.close();
  });
});

describe("phone numbers in tools", () => {
  it("the demo calendar reads any way a number is written, Hindi digits included", () => {
    for (const raw of ["9876543210", "98765 43210", "+91-98765-43210", "(0)98765-43210", "९८७६५४३२१०", "+९१ ९८७६५ ४३२१०"]) {
      expect(normalizePhone(raw), raw).toBe("+919876543210");
    }
    expect(normalizePhone("98765 432")).toBeUndefined();
  });

  it("the agent is told to fix tool errors itself and to use the caller's verified number", () => {
    const now = new Date("2026-12-10T10:00:00Z");
    for (const prompt of [
      buildVoiceSystemPrompt(testConfig(), now, { hasTools: true, callerNumber: "+919876543210" }),
      buildMessageSystemPrompt(testConfig(), "whatsapp", now, { hasTools: true, callerNumber: "+919876543210" }),
    ]) {
      expect(prompt).toContain("never for everything again");
      expect(prompt).toContain("bring them back to it");
      expect(prompt).toContain("digits 0-9");
      expect(prompt).toContain("from +919876543210");
      expect(prompt).toContain("ending 3210");
    }
    expect(buildVoiceSystemPrompt(testConfig(), now, { hasTools: true })).not.toContain("vouches for it");
  });
});

describe("each language sounds like itself", () => {
  it("the prompt carries each spoken language's own reactions, pause words and sentences, not English ones", async () => {
    const { parseBusinessConfig } = await import("../src/config/business.js");
    const base = { version: 1, business: { name: "Shop", description: "A small shop that answers calls from its customers." } };
    const hi = buildVoiceSystemPrompt(parseBusinessConfig({ ...base, agent: { name: "Priya", languages: ["en", "hi"], greeting: "Hello." } }), new Date(), {});
    expect(hi).toContain("## Hindi");
    expect(hi).toContain("\"मतलब\"");
    expect(hi).toContain("Never put English fillers");
    expect(hi).not.toContain("like \"um\" or \"so\"");
    expect(hi).not.toContain("## Marathi");
    const en = buildVoiceSystemPrompt(parseBusinessConfig({ ...base, agent: { name: "Sam", languages: ["en"], greeting: "Hello." } }), new Date(), {});
    expect(en).not.toContain("## Hindi");
  });

  it("default thinking sounds are real words in each language, not spellings of English noises", async () => {
    const { parseBusinessConfig } = await import("../src/config/business.js");
    const config = parseBusinessConfig({ version: 1, business: { name: "Shop", description: "A small shop that answers calls from its customers." }, agent: { name: "Sam", greeting: "Hello." } });
    const fillers = config.voice.thinking_fillers as Record<string, string[]>;
    expect(fillers.hi).not.toContain("उम्म…");
    expect(fillers.hi).toContain("जी…");
    expect((config.voice.checking_phrases as Record<string, string[]>).hi!.length).toBeGreaterThan(1);
  });
});
