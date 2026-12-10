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
      expect(prompt).toContain("digits 0-9");
      expect(prompt).toContain("from +919876543210");
      expect(prompt).toContain("ending 3210");
    }
    expect(buildVoiceSystemPrompt(testConfig(), now, { hasTools: true })).not.toContain("vouches for it");
  });
});
