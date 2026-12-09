import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { parseBusinessConfig } from "../src/config/business.js";
import { ToolGate } from "../src/mcp/gate.js";
import type { CallContext } from "../src/mcp/host.js";
import { type LocalTool, ToolSet } from "../src/mcp/toolset.js";
import { twilioSignature } from "../src/messaging/http.js";
import type { LLMProvider, LLMStreamOptions, ToolCall } from "../src/sdk/types.js";
import { mulawDecodeSample, mulawEncodeSample, mulawToPcm16, pcm16ToMulaw, Resampler } from "../src/telephony/audio.js";
import { answerTwiml, handleTwilioMediaSocket, streamToken } from "../src/telephony/phone-call.js";
import type { TwilioApi } from "../src/telephony/providers-api.js";
import { registerPhoneRoutes } from "../src/telephony/routes.js";
import { TwilioMediaBridge } from "../src/telephony/twilio-media.js";
import type { ClientMessage, Transport } from "../src/voice/session.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeLLM, FakeSTT, FakeTTS, silentLogger, waitFor } from "./helpers.js";

describe("telephone audio", () => {
  it("round-trips μ-law within its precision", () => {
    for (const s of [0, 100, -100, 1000, -5000, 20000, -32000]) {
      const back = mulawDecodeSample(mulawEncodeSample(s));
      expect(Math.abs(back - s)).toBeLessThanOrEqual(Math.max(16, Math.abs(s) * 0.07));
    }
    const pcm = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 5)), i * 2);
    expect(mulawToPcm16(pcm16ToMulaw(pcm)).length).toBe(320);
  });

  it("resamples in pieces without losing or adding samples", () => {
    const down = new Resampler(24000, 8000);
    const tone = (n: number) => {
      const b = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(10000 * Math.sin(i / 10)), i * 2);
      return b;
    };
    let out = 0;
    for (let i = 0; i < 10; i++) out += down.push(tone(2400)).length / 2; // 10 × 100 ms
    expect(Math.abs(out - 8000)).toBeLessThanOrEqual(1);
    const up = new Resampler(8000, 16000);
    expect(up.push(tone(160)).length / 2).toBe(320);
    // An odd byte at the end of a chunk is carried to the next one.
    const odd = new Resampler(16000, 16000);
    expect(odd.push(Buffer.from([1, 2, 3])).length + odd.push(Buffer.from([4])).length).toBe(4);
  });
});

class FakeSocket {
  sent: Array<Record<string, any>> = [];
  closed?: { code?: number; reason?: string };
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
  of(event: string) {
    return this.sent.filter((m) => m.event === event);
  }
}

describe("Twilio media bridge", () => {
  it("reports how much of a turn was heard when the caller barges in, from the marks Twilio played", async () => {
    const socket = new FakeSocket();
    const bridge = new TwilioMediaBridge(socket, 8000, silentLogger);
    const told: ClientMessage[] = [];
    bridge.attach({ handleAudio() {}, handleMessage: (m) => told.push(m) });
    bridge.handle(JSON.stringify({ event: "start", start: { streamSid: "MZ1", callSid: "CA1", customParameters: {} } }));

    bridge.transport.sendJson({ type: "audio_start", turnId: 3 });
    for (let i = 0; i < 3; i++) bridge.transport.sendAudio(Buffer.alloc(1600)); // 3 × 100 ms at 8 kHz
    const marks = socket.of("mark").map((m) => m.mark.name);
    expect(socket.of("media")).toHaveLength(3);
    bridge.handle(JSON.stringify({ event: "mark", mark: { name: marks[0] } })); // 100 ms played
    bridge.transport.sendJson({ type: "clear", turnId: 3 });
    await Promise.resolve();
    expect(socket.of("clear")).toHaveLength(1);
    expect(told).toContainEqual({ type: "cleared", turnId: 3, playedMs: 100 });
    // Audio still coming for the cleared turn is dropped; late marks don't count.
    bridge.transport.sendAudio(Buffer.alloc(1600));
    expect(socket.of("media")).toHaveLength(3);
    bridge.handle(JSON.stringify({ event: "mark", mark: { name: marks[1] } }));
    expect(told.filter((m) => m.type === "playback_idle")).toHaveLength(0);
  });

  it("says playback is idle once every mark has come back", () => {
    const socket = new FakeSocket();
    const bridge = new TwilioMediaBridge(socket, 16000, silentLogger);
    const told: ClientMessage[] = [];
    bridge.attach({ handleAudio() {}, handleMessage: (m) => told.push(m) });
    bridge.handle(JSON.stringify({ event: "start", start: { streamSid: "MZ1", callSid: "CA1" } }));
    bridge.transport.sendJson({ type: "audio_start", turnId: 1 });
    bridge.transport.sendAudio(Buffer.alloc(3200));
    bridge.transport.sendAudio(Buffer.alloc(3200));
    const [a, b] = socket.of("mark").map((m) => m.mark.name);
    bridge.handle(JSON.stringify({ event: "mark", mark: { name: a } }));
    expect(told).toEqual([]);
    bridge.handle(JSON.stringify({ event: "mark", mark: { name: b } }));
    expect(told).toEqual([{ type: "playback_idle" }]);
  });
});

describe("phone calls", () => {
  const sessions: VoiceSession[] = [];
  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((s) => s.close()));
  });

  function setup(options: { llm?: LLMProvider; phone?: object } = {}) {
    const config = parseBusinessConfig({
      version: 1,
      business: { name: "Test Clinic", description: "A small test business that answers phone calls from customers." },
      agent: { name: "Priya", languages: ["en"], greeting: "Hello." },
      voice: { thinking_filler_ms: 0, reply_mode: "stream", silence_reprompt_ms: 60000 },
      phone: options.phone ?? { missed_call: { message: "Sorry we missed you! Reply here or call back any time." } },
    });
    const stt = new FakeSTT();
    const twilio = { redirected: [] as string[], sms: [] as string[][] };
    const api = {
      redirectCall: async (sid: string, twiml: string) => void twilio.redirected.push(`${sid} ${twiml}`),
      sendSms: async (to: string, from: string, body: string) => void twilio.sms.push([to, from, body]),
    } as unknown as TwilioApi;
    const contexts: CallContext[] = [];
    const socket = new FakeSocket();
    const bridge = handleTwilioMediaSocket(socket, {
      config: () => config,
      log: silentLogger,
      ttsSampleRate: 1000,
      authToken: "tok",
      twilio: api,
      createSession: ({ transport, context, extraTools }: { transport: Transport; context: CallContext; extraTools: LocalTool[] }) => {
        contexts.push(context);
        const session = new VoiceSession({
          config,
          providers: { stt, llm: options.llm ?? new FakeLLM("We open at ten."), tts: new FakeTTS(1) },
          transport,
          logger: silentLogger,
          tools: extraTools.length ? new ToolGate(new ToolSet(undefined, extraTools), Date.now, context) : undefined,
        });
        sessions.push(session);
        return session;
      },
    });
    const start = (token = streamToken("tok", "CA123", "+919876543210")) =>
      bridge.handle(JSON.stringify({ event: "start", start: { streamSid: "MZ1", callSid: "CA123", customParameters: { from: "+919876543210", to: "+911234567890", token } } }));
    /** Twilio plays everything sent so far. */
    const playAll = () => {
      for (const m of socket.of("mark").splice(0)) bridge.handle(JSON.stringify({ event: "mark", mark: { name: m.mark.name } }));
      socket.sent = socket.sent.filter((m) => m.event !== "mark");
    };
    return { bridge, socket, stt, twilio, contexts, start, playAll };
  }

  it("refuses a stream without the right token", () => {
    const { start, socket, contexts } = setup();
    start("forged");
    expect(socket.closed).toEqual({ code: 1008, reason: "bad token" });
    expect(contexts).toEqual([]);
  });

  it("answers as the caller's verified number and sends a follow-up after a missed call", async () => {
    const { start, socket, bridge, twilio, contexts } = setup();
    start();
    expect(contexts[0]).toMatchObject({ conversationId: "CA123", channel: "voice", callerId: "phone:+919876543210", callerVerified: true });
    await waitFor(() => socket.of("media").length > 0);
    bridge.handle(JSON.stringify({ event: "stop" })); // hung up during the greeting
    await waitFor(() => twilio.sms.length === 1);
    expect(twilio.sms[0]).toEqual(["+919876543210", "+911234567890", "Sorry we missed you! Reply here or call back any time."]);
  });

  it("no follow-up once the caller has spoken", async () => {
    const { start, socket, bridge, stt, twilio, playAll } = setup();
    start();
    await waitFor(() => socket.of("media").length > 0);
    playAll();
    stt.emit({ type: "final", text: "When do you open?" });
    stt.emit({ type: "end_of_turn" });
    await waitFor(() => sessions[0]!.transcript.some((m) => m.content === "We open at ten."));
    bridge.handle(JSON.stringify({ event: "stop" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(twilio.sms).toEqual([]);
  });

  it("transfers to a person after the agent says it is connecting them", async () => {
    class TransferLLM implements LLMProvider {
      readonly id = "transfer";
      round = 0;
      async *stream(_o: LLMStreamOptions): AsyncIterable<string | ToolCall> {
        this.round++;
        if (this.round === 1) yield { type: "tool_call", id: "t1", name: "transfer_call", input: { reason: "wants a person" } };
        else yield "Sure, connecting you now.";
      }
    }
    const { start, socket, bridge, stt, twilio, playAll } = setup({ llm: new TransferLLM(), phone: { transfer_to: "+912222222222" } });
    start();
    await waitFor(() => socket.of("media").length > 0);
    playAll();
    stt.emit({ type: "final", text: "Can I talk to a person?" });
    stt.emit({ type: "end_of_turn" });
    await waitFor(() => sessions[0]!.transcript.some((m) => m.content === "Sure, connecting you now."));
    expect(twilio.redirected).toEqual([]); // not while the line is still playing
    await new Promise((r) => setTimeout(r, 30));
    playAll();
    await waitFor(() => twilio.redirected.length === 1);
    expect(twilio.redirected[0]).toBe("CA123 <Response><Dial>+912222222222</Dial></Response>");
    bridge.handle(JSON.stringify({ event: "stop" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(twilio.sms).toEqual([]);
  });
});

describe("Twilio voice webhook", () => {
  it("answers a signed call with a media stream carrying the caller and a token", async () => {
    const app = Fastify();
    await app.register((await import("@fastify/websocket")).default);
    await registerPhoneRoutes(app, {
      env: { TWILIO_AUTH_TOKEN: "tok", PUBLIC_URL: "https://rx.example.com" },
      log: silentLogger,
      deps: () => ({}) as never,
    });
    const params = { CallSid: "CA9", From: "+919876543210", To: "+911234567890" };
    const form = new URLSearchParams(params).toString();
    const headers = { "content-type": "application/x-www-form-urlencoded" };
    expect((await app.inject({ method: "POST", url: "/webhooks/twilio/voice", headers: { ...headers, "x-twilio-signature": "x" }, payload: form })).statusCode).toBe(403);
    const ok = await app.inject({
      method: "POST",
      url: "/webhooks/twilio/voice",
      headers: { ...headers, "x-twilio-signature": twilioSignature("tok", "https://rx.example.com/webhooks/twilio/voice", params) },
      payload: form,
    });
    expect(ok.body).toBe(answerTwiml("https://rx.example.com", "tok", { callSid: "CA9", from: "+919876543210", to: "+911234567890" }));
    expect(ok.body).toContain('<Stream url="wss://rx.example.com/twilio/media">');
    await app.close();
  });
});
