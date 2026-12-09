import { afterEach, describe, expect, it } from "vitest";
import { parseBusinessConfig } from "../src/config/business.js";
import { ToolGate } from "../src/mcp/gate.js";
import type { McpHost } from "../src/mcp/host.js";
import type { ChatMessage, LLMProvider, LLMStreamOptions, ToolCall } from "../src/sdk/types.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeSTT, FakeTTS, RecordingTransport, silentLogger, waitFor } from "./helpers.js";
import { demoHost, NOW } from "./mcp-helpers.js";

type Step = (messages: ChatMessage[]) => Array<string | ToolCall>;

/** A model that answers each call with the next scripted step, looking at the messages it was sent. */
class ToolScriptLLM implements LLMProvider {
  readonly id = "tool-script";
  calls: LLMStreamOptions[] = [];
  constructor(private readonly steps: Step[]) {}
  async *stream(options: LLMStreamOptions): AsyncIterable<string | ToolCall> {
    this.calls.push(options);
    const step = this.steps.shift();
    if (!step) throw new Error("script ran out");
    for (const piece of step(options.messages)) {
      await new Promise((r) => setTimeout(r, 2));
      yield piece;
    }
  }
}

const tool = (name: string, input: Record<string, unknown>, id = `t${Math.random()}`): ToolCall => ({ type: "tool_call", id, name, input });
const lastTool = (m: ChatMessage[]) => JSON.parse([...m].reverse().find((x) => x.role === "tool")!.content);
const booking = { name: "Rahul", phone: "9876543210", service: "cleaning", date: "2026-12-11", time: "16:00" };

let host: McpHost | undefined;
afterEach(async () => host?.close());

async function setup(steps: Step[]) {
  const demo = await demoHost();
  host = demo.host;
  const llm = new ToolScriptLLM(steps);
  const stt = new FakeSTT();
  const transport = new RecordingTransport();
  const config = parseBusinessConfig({
    version: 1,
    business: { name: "Test Clinic", description: "A small test business that answers phone calls from customers.", timezone: "Asia/Kolkata" },
    agent: { name: "Priya", languages: ["en", "hi"], greeting: "Hello." },
    voice: { thinking_filler_ms: 0, checking_phrases: { en: ["Let me check."] } },
  });
  const session = new VoiceSession({
    config,
    providers: { stt, llm, tts: new FakeTTS() },
    transport,
    logger: silentLogger,
    tools: new ToolGate(host, () => NOW.getTime()),
  });
  await session.start();
  await waitFor(() => transport.of("agent_done").length === 1);
  session.handleMessage({ type: "playback_idle" });
  await new Promise((r) => setTimeout(r, 80)); // clips render
  return { session, transport, llm, calendar: demo.calendar };
}

async function say(ctx: Awaited<ReturnType<typeof setup>>, text: string) {
  const done = ctx.transport.of("agent_done").length;
  ctx.session.handleMessage({ type: "text", text });
  await waitFor(() => ctx.transport.of("agent_done").length === done + 1, 4000);
  ctx.session.handleMessage({ type: "playback_idle" });
  const turnId = ctx.transport.of("agent_done").at(-1)!.turnId;
  return ctx.transport.of("assistant_sentence").filter((m) => m.turnId === turnId).map((m) => m.text);
}

describe("calls with MCP tools", () => {
  it("looks things up: says 'let me check', runs the tool, answers from the result", async () => {
    const ctx = await setup([
      () => [tool("check_availability", { date: "2026-12-11" })],
      (m) => [`Tomorrow I have ${lastTool(m).data.free_slots[0]} or ${lastTool(m).data.free_slots[1]}.`],
    ]);
    const spoken = await say(ctx, "Any slots tomorrow?");
    expect(spoken).toEqual(["Let me check.", "Tomorrow I have 10:00 or 11:00."]);

    expect(ctx.llm.calls[0]!.tools!.map((t) => t.name)).toContain("book_appointment");
    const history = ctx.session.transcript;
    const assistantCall = history.find((m) => m.toolCalls?.length)!;
    expect(assistantCall.toolCalls![0]!.name).toBe("check_availability");
    expect(history.find((m) => m.role === "tool")!.content).toContain('"status":"ok"');
    expect(history.at(-1)).toEqual({ role: "assistant", content: "Let me check. Tomorrow I have 10:00 or 11:00." });
    expect(ctx.llm.calls[0]!.messages[0]!.content).toContain("# Tools");
  });

  it("books only after the server's read-back and the caller's yes", async () => {
    const ctx = await setup([
      () => [tool("book_appointment", booking)],
      () => [tool("book_appointment", booking)],
      (m) => [`Done, you're booked. Your booking number is ${lastTool(m).data.booking.id}.`],
    ]);

    const readBack = await say(ctx, "Book a cleaning for Rahul tomorrow at 4, my number is 9876543210");
    expect(readBack).toEqual(["So that's a cleaning on Friday, 11 December at 4 pm for Rahul, number 9 8 7 6 5 4 3 2 1 0. Shall I book it?"]);
    expect(ctx.calendar.bookings.size).toBe(0);

    const confirmed = await say(ctx, "Yes please");
    expect(ctx.calendar.bookings.size).toBe(1);
    expect(confirmed).toEqual(["Let me check.", "Done, you're booked. Your booking number is B1001."]);
  });

  it("doesn't book if the caller hesitates", async () => {
    const ctx = await setup([
      () => [tool("book_appointment", booking)],
      () => [tool("book_appointment", booking)],
    ]);
    await say(ctx, "Book a cleaning tomorrow at 4 for Rahul, 9876543210");
    const again = await say(ctx, "Hmm, wait, what was the time?");
    expect(ctx.calendar.bookings.size).toBe(0);
    expect(again[0]).toContain("Shall I book it?");
  });

  it("stops after too many tool rounds and apologises instead of looping", async () => {
    const lookup = () => [tool("check_availability", { date: "2026-12-11" })];
    const ctx = await setup([lookup, lookup, lookup, lookup]);
    const spoken = await say(ctx, "Any slots?");
    expect(spoken.at(-1)).toBe("Sorry, I'm having a little trouble right now. Could you please say that again?");
    expect(ctx.llm.calls).toHaveLength(4);
  });
});
