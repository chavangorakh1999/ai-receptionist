import { describe, expect, it } from "vitest";
import { checkReply } from "../src/agent/guard.js";
import { parseBusinessConfig } from "../src/config/business.js";
import type { ToolExecution } from "../src/mcp/gate.js";
import type { LLMProvider, LLMStreamOptions } from "../src/sdk/types.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeSTT, FakeTTS, RecordingTransport, silentLogger, waitFor } from "./helpers.js";

const booked: ToolExecution = { tool: "book_appointment", args: {}, status: "ok", at: 0, write: true };

describe("checkReply", () => {
  it.each([
    "Done, I've booked you in for 4 pm.",
    "Your appointment is confirmed for Friday.",
    "That's cancelled now.",
    "It has been rescheduled to Monday.",
    "Your booking number is B1001.",
    "जी, आपका अपॉइंटमेंट बुक हो गया है।",
    "मैंने आपकी बुकिंग कैंसल कर दी है।",
    "आपकी अपॉइंटमेंट पक्की हो गई।",
    "Your order has been placed, it'll reach you in 40 minutes.",
    "Great, your table is reserved for eight.",
    "I've sent the invoice to your email.",
    "Your refund has been processed and submitted.",
    "आपका ऑर्डर प्लेस हो गया है।",
  ])("stops an unbacked claim: %s", (text) => {
    expect(checkReply(text, []).ok).toBe(false);
  });

  it.each([
    "Shall I book it?",
    "I can book that for you. What's your name?",
    "Would you like to cancel it?",
    "To book, I'll need your phone number.",
    "क्या मैं बुक कर दूँ?",
    "बुक करने के लिए आपका नाम बताइए।",
    "Our timings have been changed recently, we now open at nine.",
    "Should I place the order?",
    "Orders placed before six are delivered the same day.",
  ])("lets offers and questions through: %s", (text) => {
    expect(checkReply(text, []).ok).toBe(true);
  });

  it("allows the claim once a write tool succeeded", () => {
    expect(checkReply("Done, I've booked you in.", [booked]).ok).toBe(true);
    expect(checkReply("Done, I've booked you in.", [{ ...booked, status: "unknown" }]).ok).toBe(false);
    expect(checkReply("Done, I've booked you in.", [{ ...booked, write: false }]).ok).toBe(false);
  });
});

class Replies implements LLMProvider {
  readonly id = "replies";
  calls: LLMStreamOptions[] = [];
  constructor(private readonly replies: string[]) {}
  async *stream(options: LLMStreamOptions): AsyncIterable<string> {
    this.calls.push(options);
    yield this.replies.shift() ?? "";
  }
}

async function call(replies: string[], replyMode: "complete" | "stream" = "complete") {
  const llm = new Replies(replies);
  const transport = new RecordingTransport();
  const config = parseBusinessConfig({
    version: 1,
    business: { name: "Test Clinic", description: "A small test business that answers phone calls from customers." },
    agent: { name: "Priya", languages: ["en"], greeting: "Hello." },
    voice: { thinking_filler_ms: 0, reply_mode: replyMode, unverified_claim_reply: "I'll have the staff confirm that." },
  });
  const session = new VoiceSession({ config, providers: { stt: new FakeSTT(), llm, tts: new FakeTTS() }, transport, logger: silentLogger });
  await session.start();
  await waitFor(() => transport.of("agent_done").length === 1);
  session.handleMessage({ type: "text", text: "Book me for 4 pm tomorrow." });
  await waitFor(() => transport.of("agent_done").length === 2);
  const turnId = transport.of("agent_done").at(-1)!.turnId;
  return {
    llm,
    spoken: transport.of("assistant_sentence").filter((m) => m.turnId === turnId).map((m) => m.text),
    metrics: transport.of("metrics").at(-1)!.metrics,
    history: session.transcript,
  };
}

describe("outcome guard in a call", () => {
  it("asks the model again when it claims a booking no tool made", async () => {
    const { llm, spoken, metrics } = await call(["Done, I've booked you for 4 pm.", "I can't book directly, but I can take your details for the staff."]);
    expect(spoken).toEqual(["I can't book directly, but I can take your details for the staff."]);
    expect(llm.calls[1]!.messages.at(-1)!.content).toContain("no tool result");
    expect(metrics.guarded).toBe(true);
  });

  it("falls back to a safe line if the retry claims it too", async () => {
    const { spoken, history } = await call(["Done, I've booked you for 4 pm.", "Your appointment is confirmed."]);
    expect(spoken).toEqual(["I'll have the staff confirm that."]);
    expect(history.at(-1)!.content).toBe("I'll have the staff confirm that.");
  });

  it("stops a false claim mid-reply in stream mode", async () => {
    const { spoken } = await call(["Sure thing, Rahul. I've booked you for 4 pm. See you then!"], "stream");
    expect(spoken).toEqual(["Sure thing, Rahul.", "I'll have the staff confirm that."]);
  });
});
