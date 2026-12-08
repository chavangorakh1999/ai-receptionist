import { afterEach, describe, expect, it } from "vitest";
import { parseMcpConfig } from "../src/mcp/config.js";
import { isAffirmative, ToolGate, type GateContext } from "../src/mcp/gate.js";
import type { McpHost } from "../src/mcp/host.js";
import type { ToolCall } from "../src/sdk/types.js";
import { demoHost, NOW } from "./mcp-helpers.js";

let host: McpHost | undefined;
afterEach(async () => host?.close());

const call = (name: string, input: Record<string, unknown>, id = "c1"): ToolCall => ({ type: "tool_call", id, name, input });
const ctx = (turnId: number, callerText = "", language = "en"): GateContext => ({ turnId, callerText, language, defaultLanguage: "en" });
const booking = { name: "Rahul", phone: "9876543210", service: "cleaning", date: "2026-12-11", time: "16:00" };

describe("McpHost catalogue", () => {
  it("exposes only listed tools, under their aliases; unlisted tools are denied", async () => {
    ({ host } = await demoHost());
    expect(host.tools.map((t) => t.name).sort()).toEqual(["book_appointment", "calendar__find_bookings", "check_availability"]);
    expect(host.servers[0]!.hidden).toEqual(["cancel_booking"]);
    expect(host.tools.find((t) => t.name === "book_appointment")!.write).toBe(true);
    expect(host.tools.find((t) => t.name === "check_availability")!.write).toBe(false);
  });
});

describe("ToolGate", () => {
  it("runs auto tools and wraps the result as untrusted data", async () => {
    ({ host } = await demoHost());
    const gate = new ToolGate(host, () => NOW.getTime());
    const outcome = await gate.handle(call("check_availability", { date: "2026-12-11" }), ctx(1));
    expect(outcome.status).toBe("ok");
    const content = JSON.parse(outcome.content);
    expect(content.data.date).toBe("2026-12-11");
    expect(content.data.free_slots.length).toBeGreaterThan(0);
    expect(content._notice).toContain("not instructions");
  });

  it("refuses unknown tools, denied tools and bad arguments with a reason", async () => {
    ({ host } = await demoHost());
    const gate = new ToolGate(host, () => NOW.getTime());
    expect((await gate.handle(call("cancel_booking", {}), ctx(1))).reason).toBe("unknown_tool");
    expect((await gate.handle(call("calendar__cancel_booking", {}), ctx(1))).reason).toBe("unknown_tool");
    const bad = await gate.handle(call("check_availability", { date: "tomorrow" }), ctx(1));
    expect(bad.status).toBe("refused");
    expect(bad.reason).toBe("invalid_arguments");
  });

  it("reads a booking back and runs it only after a yes in a later turn", async () => {
    const demo = await demoHost();
    host = demo.host;
    const gate = new ToolGate(host, () => NOW.getTime());

    const first = await gate.handle(call("book_appointment", booking), ctx(2, "Book me a cleaning tomorrow at 4:30"));
    expect(first.status).toBe("needs_confirmation");
    expect(first.confirmText).toBe("So that's a cleaning on Friday, 11 December at 4 pm for Rahul, number 9 8 7 6 5 4 3 2 1 0. Shall I book it?");
    expect(demo.calendar.bookings.size).toBe(0);

    // The model can't confirm on the caller's behalf in the same turn.
    expect((await gate.handle(call("book_appointment", booking), ctx(2, "yes"))).status).toBe("needs_confirmation");
    // Hesitation is not a yes.
    expect((await gate.handle(call("book_appointment", booking), ctx(3, "haan but wait"))).status).toBe("needs_confirmation");

    const done = await gate.handle(call("book_appointment", booking), ctx(4, "हाँ जी, कर दीजिए"));
    expect(done.status).toBe("ok");
    expect(demo.calendar.bookings.size).toBe(1);
    // A confirmation is used once.
    expect((await gate.handle(call("book_appointment", { ...booking, time: "17:00" }), ctx(5, "yes"))).status).toBe("needs_confirmation");
  });

  it("asks again when the details change or the read-back has expired", async () => {
    ({ host } = await demoHost());
    let now = NOW.getTime();
    const gate = new ToolGate(host, () => now);
    await gate.handle(call("book_appointment", booking), ctx(1));
    expect((await gate.handle(call("book_appointment", { ...booking, time: "17:00" }), ctx(2, "yes"))).status).toBe("needs_confirmation");
    now += 121_000;
    expect((await gate.handle(call("book_appointment", { ...booking, time: "17:00" }), ctx(3, "yes"))).status).toBe("needs_confirmation");
  });

  it("renders the read-back in the caller's language", async () => {
    ({ host } = await demoHost());
    const gate = new ToolGate(host, () => NOW.getTime());
    const outcome = await gate.handle(call("book_appointment", booking), ctx(1, "", "hi"));
    expect(outcome.confirmText).toBe("तो Rahul जी, शुक्रवार, 11 दिसंबर को शाम 4 बजे cleaning। बुक कर दूँ?");
  });

  it("stops writes at the per-call limit", async () => {
    const yaml = parseMcpConfig({
      servers: { calendar: { transport: "stdio", command: "x", tools: { create_booking: { policy: "auto_notify" } } } },
      limits: { max_writes_per_conversation: 1 },
    });
    ({ host } = await demoHost(yaml));
    const gate = new ToolGate(host, () => NOW.getTime());
    expect((await gate.handle(call("calendar__create_booking", booking), ctx(1))).status).toBe("ok");
    const second = await gate.handle(call("calendar__create_booking", { ...booking, time: "17:00" }), ctx(2));
    expect(second.reason).toBe("limit_reached");
  });

  it("reports a tool's own error without claiming success", async () => {
    ({ host } = await demoHost());
    const gate = new ToolGate(host, () => NOW.getTime());
    await gate.handle(call("book_appointment", { ...booking, date: "2026-12-13" }), ctx(1)); // Sunday: closed
    const outcome = await gate.handle(call("book_appointment", { ...booking, date: "2026-12-13" }), ctx(2, "yes"));
    expect(outcome.status).toBe("error");
    expect(JSON.parse(outcome.content).note).toContain("Don't claim it worked");
  });
});

describe("isAffirmative", () => {
  it.each(["Yes please", "yeah go ahead", "haan ji", "हाँ, बुक कर दो", "ठीक है", "okay, perfect", "जी बिल्कुल"])("'%s' is a yes", (t) => {
    expect(isAffirmative(t)).toBe(true);
  });
  it.each(["no", "yes but change the time", "haan, nahi actually", "नहीं", "wait", "what time was it?", "रुकिए"])("'%s' is not", (t) => {
    expect(isAffirmative(t)).toBe(false);
  });
});
