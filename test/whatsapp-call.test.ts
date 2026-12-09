import OpusScript from "opusscript";
import { afterEach, describe, expect, it } from "vitest";
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, RtpHeader, RtpPacket } from "werift";
import { parseBusinessConfig } from "../src/config/business.js";
import type { CallContext } from "../src/mcp/host.js";
import { type CallAction, OpusBridge, WhatsAppCalls } from "../src/telephony/whatsapp-call.js";
import type { ClientMessage, Transport } from "../src/voice/session.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeLLM, FakeSTT, FakeTTS, silentLogger, waitFor } from "./helpers.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Opus bridge", () => {
  function bridge() {
    const sent: RtpPacket[] = [];
    const told: ClientMessage[] = [];
    const b = new OpusBridge(1000, silentLogger);
    b.attach({ handleAudio() {}, handleMessage: (m) => told.push(m) });
    b.start({ writeRtp: (p: RtpPacket) => sent.push(p) } as unknown as MediaStreamTrack, 111);
    return { b, sent, told };
  }

  it("sends speech in real time and reports how much was heard on barge-in", async () => {
    const { b, sent, told } = bridge();
    b.onSessionMessage({ type: "audio_start", turnId: 2 });
    b.sendAudio(Buffer.alloc(1000)); // 500 ms at 1 kHz
    await sleep(110);
    expect(sent.length).toBeGreaterThan(2);
    expect(sent.length).toBeLessThan(12); // paced, not all 25 frames at once
    expect(sent[0]!.header.marker).toBe(true);
    b.onSessionMessage({ type: "clear", turnId: 2 });
    await Promise.resolve();
    const cleared = told.find((m) => m.type === "cleared") as { playedMs: number } | undefined;
    expect(cleared?.playedMs).toBe(sent.length * 20);
    const before = sent.length;
    b.sendAudio(Buffer.alloc(200)); // late audio for the cleared turn
    await sleep(60);
    expect(sent.length).toBe(before);
    b.stop();
  });

  it("says playback is idle only after the turn is done and its audio has played", async () => {
    const { b, told } = bridge();
    b.onSessionMessage({ type: "audio_start", turnId: 1 });
    b.sendAudio(Buffer.alloc(120)); // 60 ms
    await sleep(120); // played out, but the turn may still be speaking
    expect(told).toEqual([]);
    b.onSessionMessage({ type: "agent_done", turnId: 1 });
    expect(told).toEqual([{ type: "playback_idle" }]);
    b.stop();
  });
});

describe("WhatsApp calls", () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((f) => f()));
  });

  /** A WebRTC peer standing in for WhatsApp: offers Opus audio, as WhatsApp's media server does. */
  async function fakeWhatsApp() {
    const pc = new RTCPeerConnection({ codecs: { audio: [new RTCRtpCodecParameters({ mimeType: "audio/opus", clockRate: 48000, channels: 2 })] } });
    cleanup.push(() => pc.close());
    const track = new MediaStreamTrack({ kind: "audio" });
    pc.addTransceiver(track, { direction: "sendrecv" });
    const heard: Buffer[] = [];
    pc.onTrack.subscribe((t) => t.onReceiveRtp.subscribe((rtp) => heard.push(rtp.payload)));
    await pc.setLocalDescription(await pc.createOffer());
    await waitFor(() => pc.iceGatheringState === "complete", 5000);
    const encoder = new OpusScript(48000, 1, OpusScript.Application.VOIP);
    let seq = 0;
    const speak = async (frames: number) => {
      const pcm = Buffer.alloc(1920);
      for (let i = 0; i < 960; i++) pcm.writeInt16LE(Math.round(6000 * Math.sin(i / 8)), i * 2);
      for (let i = 0; i < frames; i++) {
        const header = new RtpHeader({ payloadType: 96, sequenceNumber: seq++, timestamp: seq * 960, marker: i === 0 });
        track.writeRtp(new RtpPacket(header, Buffer.from(encoder.encode(pcm, 960))));
        await sleep(20);
      }
    };
    return { pc, offer: pc.localDescription!.sdp, heard, speak };
  }

  function setup() {
    const config = parseBusinessConfig({
      version: 1,
      business: { name: "Test Clinic", description: "A small test business that answers WhatsApp calls from customers." },
      agent: { name: "Priya", languages: ["en"], greeting: "Hello." },
      voice: { thinking_filler_ms: 0, reply_mode: "stream", silence_reprompt_ms: 60000 },
      phone: { missed_call: { message: "Sorry we missed you! Reply here any time." } },
    });
    const stt = new FakeSTT();
    const actions: Array<{ id: string; action: CallAction; sdp?: string }> = [];
    const texts: string[][] = [];
    const contexts: CallContext[] = [];
    const sessions: VoiceSession[] = [];
    let onAnswer: (sdp: string) => Promise<void> = async () => {};
    const calls = new WhatsAppCalls({
      config: () => config,
      log: silentLogger,
      ttsSampleRate: 1000,
      connectTimeoutMs: 3000,
      callAction: async (id, action, sdp) => {
        actions.push({ id, action, sdp });
        if (action === "pre_accept" && sdp) await onAnswer(sdp);
      },
      sendText: async (to, text) => void texts.push([to, text]),
      createSession: ({ transport, context }: { transport: Transport; context: CallContext }) => {
        contexts.push(context);
        const session = new VoiceSession({
          config,
          providers: { stt, llm: new FakeLLM("We open at ten."), tts: new FakeTTS(1) },
          transport,
          logger: silentLogger,
        });
        sessions.push(session);
        return session;
      },
    });
    cleanup.push(() => calls.close());
    return { calls, stt, actions, texts, contexts, sessions, setOnAnswer: (f: typeof onAnswer) => (onAnswer = f) };
  }

  it("answers with pre_accept then accept, talks over WebRTC, and follows up when the caller hangs up unheard", async () => {
    const wa = await fakeWhatsApp();
    const { calls, stt, actions, texts, contexts, setOnAnswer } = setup();
    setOnAnswer((sdp) => wa.pc.setRemoteDescription({ type: "answer", sdp }));

    const connect = { id: "wacid.1", from: "919876543210", to: "911234567890", event: "connect", direction: "USER_INITIATED", session: { sdp_type: "offer", sdp: wa.offer } };
    calls.handle(connect);
    calls.handle(connect); // a retried webhook is ignored
    await waitFor(() => actions.some((a) => a.action === "accept"), 8000);
    expect(actions.map((a) => a.action)).toEqual(["pre_accept", "accept"]);
    expect(actions[0]!.sdp).toBe(actions[1]!.sdp); // accept carries the same answer
    expect(actions[0]!.sdp).toMatch(/a=rtpmap:\d+ opus\/48000\/2/);
    expect(contexts[0]).toMatchObject({ conversationId: "wacid.1", channel: "voice", callerId: "phone:+919876543210", callerVerified: true });

    await waitFor(() => wa.heard.length > 0, 3000); // the greeting
    await wa.speak(5);
    await waitFor(() => stt.received > 0, 2000); // the caller's voice reaches speech recognition

    calls.handle({ id: "wacid.1", event: "terminate", status: "COMPLETED" });
    await waitFor(() => texts.length === 1);
    expect(texts[0]).toEqual(["919876543210", "Sorry we missed you! Reply here any time."]);
    expect(actions.some((a) => a.action === "terminate")).toBe(false); // WhatsApp ended it, not us
    expect(calls.active).toBe(0);
  }, 20000);

  it("hangs up a call it cannot answer, and declines calls beyond the limit", async () => {
    const { calls, actions } = setup();
    // A call whose offer can't be answered ends with a terminate.
    calls.handle({ id: "wacid.bad", from: "919876543210", event: "connect", session: { sdp_type: "offer", sdp: "v=0\r\n" } });
    await waitFor(() => actions.some((a) => a.action === "terminate"), 3000);
    expect(actions.find((a) => a.action === "terminate")?.id).toBe("wacid.bad");

    const limited = new WhatsAppCalls({
      config: () => {
        throw new Error("unused");
      },
      log: silentLogger,
      ttsSampleRate: 1000,
      maxCalls: 0,
      callAction: async (id, action) => void actions.push({ id, action }),
      createSession: () => {
        throw new Error("unused");
      },
    });
    limited.handle({ id: "wacid.2", from: "919876543210", event: "connect", session: { sdp_type: "offer", sdp: "v=0\r\n" } });
    await waitFor(() => actions.some((a) => a.id === "wacid.2"));
    expect(actions.find((a) => a.id === "wacid.2")?.action).toBe("reject");
  });
});
