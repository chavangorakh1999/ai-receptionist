import OpusScript from "opusscript";
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, RtpHeader, RtpPacket } from "werift";
import type { BusinessConfig } from "../config/business.js";
import { callerFor } from "../identity/phone.js";
import type { CallContext } from "../mcp/host.js";
import type { LocalTool } from "../mcp/toolset.js";
import { localized } from "../voice/language.js";
import type { ClientMessage, Logger, ServerMessage, Transport, VoiceSession } from "../voice/session.js";
import { INPUT_SAMPLE_RATE } from "../voice/session.js";
import { Resampler } from "./audio.js";

const OPUS_RATE = 48000;
const FRAME_MS = 20;
const FRAME_SAMPLES = (OPUS_RATE / 1000) * FRAME_MS; // 960
const FRAME_BYTES = FRAME_SAMPLES * 2;

/** A call event from the WhatsApp Cloud API webhook (field "calls"). */
export interface WhatsAppCallEvent {
  id: string;
  from?: string;
  to?: string;
  event: string; // "connect" | "terminate" | ...
  direction?: string; // "USER_INITIATED" | "BUSINESS_INITIATED"
  timestamp?: string;
  session?: { sdp_type?: string; sdp?: string };
  status?: string;
  duration?: number;
}

export type CallAction = "pre_accept" | "accept" | "reject" | "terminate";

export interface WhatsAppCallDeps {
  config: () => BusinessConfig;
  log: Logger;
  ttsSampleRate: number;
  defaultCountryCode?: string;
  createSession(options: { transport: Transport; context: CallContext; extraTools: LocalTool[]; log: Logger }): VoiceSession;
  /** POST /{phone-number-id}/calls. */
  callAction(callId: string, action: CallAction, sdp?: string): Promise<void>;
  /** For the missed-call message (the call opened WhatsApp's customer service window). */
  sendText?(to: string, text: string): Promise<void>;
  sendTemplate?(to: string, name: string, language: string): Promise<void>;
  /** Calls answered at once; more are declined. */
  maxCalls?: number;
  /** STUN/TURN servers, if the host is behind NAT without a public address. */
  iceServers?: { urls: string }[];
  /** UDP ports for call audio (open them in your firewall), e.g. [40000, 40100]. */
  portRange?: [number, number];
  /** The server's public IP, when it sits behind NAT (Docker, a cloud VM) and only knows its private one. */
  publicIp?: string;
  /** How long to wait for media to connect after pre_accept before accepting anyway. */
  connectTimeoutMs?: number;
}

/**
 * Answers WhatsApp voice calls (Cloud API Calling). A call arrives as a webhook with an SDP offer;
 * we answer it with a WebRTC peer of our own (Opus audio), send pre_accept and then accept with
 * that answer, and run the same voice session as phone and browser calls over the media.
 * Calls that customers start are free on WhatsApp's side.
 */
export class WhatsAppCalls {
  private readonly calls = new Map<string, WhatsAppCall>();
  /** Calls already handled, so a retried webhook doesn't answer one twice. */
  private readonly seen = new Set<string>();

  constructor(private readonly deps: WhatsAppCallDeps) {}

  get active(): number {
    return this.calls.size;
  }

  handle(event: WhatsAppCallEvent): void {
    if (!event.id) return;
    if (event.event === "connect" && event.session?.sdp_type === "offer" && event.session.sdp && event.direction !== "BUSINESS_INITIATED") {
      if (this.seen.has(event.id)) return; // Meta retries deliveries
      this.seen.add(event.id);
      if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value!);
      if (this.calls.size >= (this.deps.maxCalls ?? 10)) {
        this.deps.log.warn({ call: event.id }, "WhatsApp call declined: too many calls at once");
        void this.deps.callAction(event.id, "reject").catch((err: unknown) => this.deps.log.error({ err }, "WhatsApp reject failed"));
        return;
      }
      const call = new WhatsAppCall(event, this.deps, () => this.calls.delete(event.id));
      this.calls.set(event.id, call);
      void call.answer();
    } else if (event.event === "terminate") {
      this.calls.get(event.id)?.end("caller hung up", false);
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.calls.values()].map((c) => c.end("server shutting down", true)));
  }
}

class WhatsAppCall {
  private readonly pc: RTCPeerConnection;
  private readonly bridge: OpusBridge;
  private session?: VoiceSession;
  private ended = false;
  private readonly log: Logger;

  constructor(
    private readonly event: WhatsAppCallEvent,
    private readonly deps: WhatsAppCallDeps,
    private readonly onEnd: () => void,
  ) {
    this.log = (deps.log as Logger & { child?: (o: object) => Logger }).child?.({ conversation: event.id }) ?? deps.log;
    this.pc = new RTCPeerConnection({
      codecs: { audio: [new RTCRtpCodecParameters({ mimeType: "audio/opus", clockRate: OPUS_RATE, channels: 2 })] },
      iceServers: deps.iceServers ?? [],
      icePortRange: deps.portRange,
      iceAdditionalHostAddresses: deps.publicIp ? [deps.publicIp] : undefined,
    });
    this.bridge = new OpusBridge(deps.ttsSampleRate, this.log);
  }

  async answer(): Promise<void> {
    const { id } = this.event;
    try {
      this.pc.onTrack.subscribe((track) => track.onReceiveRtp.subscribe((rtp) => this.bridge.receive(rtp.payload)));
      await this.pc.setRemoteDescription({ type: "offer", sdp: this.event.session!.sdp! });
      const transceiver = this.pc.getTransceivers().find((t) => t.kind === "audio");
      if (!transceiver) throw new Error("the offer has no audio");
      transceiver.setDirection("sendrecv");
      const track = new MediaStreamTrack({ kind: "audio" });
      transceiver.sender.replaceTrack(track);
      await this.pc.setLocalDescription(await this.pc.createAnswer());
      await waitFor((done) => {
        if (this.pc.iceGatheringState === "complete") done();
        this.pc.iceGatheringStateChange.subscribe((s) => s === "complete" && done());
      }, 5000);
      const sdp = this.pc.localDescription?.sdp;
      if (!sdp) throw new Error("no SDP answer");
      const payloadType = Number(/a=rtpmap:(\d+) opus\//i.exec(sdp)?.[1] ?? 111);
      this.bridge.start(track, payloadType);

      // pre_accept lets media connect while WhatsApp still shows the call ringing; accept must carry the same SDP.
      await this.deps.callAction(id, "pre_accept", sdp);
      const connected = await waitFor((done) => {
        if (this.pc.connectionState === "connected") done();
        this.pc.connectionStateChange.subscribe((s) => s === "connected" && done());
      }, this.deps.connectTimeoutMs ?? 8000);
      if (!connected) this.log.warn({}, "WhatsApp call: media not connected yet, accepting anyway");
      if (this.ended) return;
      await this.deps.callAction(id, "accept", sdp);
      this.pc.connectionStateChange.subscribe((s) => {
        if (s === "failed" || s === "closed") void this.end("connection lost", true);
      });
      this.startSession();
    } catch (err) {
      this.log.error({ err }, "could not answer the WhatsApp call");
      await this.end("answer failed", true);
    }
  }

  private startSession(): void {
    const from = this.event.from ?? "";
    const context: CallContext = {
      conversationId: this.event.id,
      workspaceId: "default",
      channel: "voice",
      // WhatsApp ids are full international numbers without the "+".
      ...callerFor("whatsapp", { phone: from ? `+${from.replace(/^\+/, "")}` : undefined }, { defaultCountryCode: this.deps.defaultCountryCode }),
    };
    this.log.info({ caller: context.callerId }, "WhatsApp call answered");
    const transport: Transport = {
      sendJson: (m) => this.bridge.onSessionMessage(m),
      sendAudio: (chunk) => this.bridge.sendAudio(chunk),
      close: () => void this.end("agent hung up", true),
    };
    this.session = this.deps.createSession({ transport, context, extraTools: [], log: this.log });
    this.bridge.attach(this.session);
    this.session.start().catch((err: Error) => {
      this.log.error({ err }, "could not start the WhatsApp call");
      void this.end("start failed", true);
    });
  }

  /** Ends the call; `hangUp` tells WhatsApp (not needed when WhatsApp told us). */
  async end(reason: string, hangUp: boolean): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.onEnd();
    this.bridge.stop();
    if (hangUp) await this.deps.callAction(this.event.id, "terminate").catch((err: unknown) => this.log.warn({ err }, "WhatsApp terminate failed"));
    await this.pc.close().catch(() => undefined);
    const s = this.session;
    if (!s) return;
    await s.close(reason);
    if (reason === "caller hung up") await this.followUpIfMissed(s);
  }

  private async followUpIfMissed(s: VoiceSession): Promise<void> {
    const missed = this.deps.config().phone.missed_call;
    const to = (this.event.from ?? "").replace(/^\+/, "");
    if (!missed || !to || s.transcript.some((m) => m.role === "user")) return;
    try {
      if (missed.message && this.deps.sendText) {
        const config = this.deps.config();
        await this.deps.sendText(to, localized(missed.message, s.language, config.agent.languages[0] ?? "en"));
      } else if (missed.whatsapp_template && this.deps.sendTemplate) {
        await this.deps.sendTemplate(to, missed.whatsapp_template.name, missed.whatsapp_template.language);
      } else return;
      this.log.info({}, "missed WhatsApp call: follow-up sent");
    } catch (err) {
      this.log.error({ err }, "missed WhatsApp call: follow-up failed");
    }
  }
}

interface SessionPort {
  handleAudio(chunk: Buffer): void;
  handleMessage(message: ClientMessage): void;
}

/**
 * Audio between WebRTC (Opus at 48 kHz, 20 ms frames) and the voice session (PCM16). Outgoing
 * speech is queued and sent in real time, one frame every 20 ms, so the queue says exactly how
 * much the caller has heard: that is what barge-in and "finished speaking" are measured by.
 */
export class OpusBridge {
  private readonly decoder = new OpusScript(OPUS_RATE, 1, OpusScript.Application.VOIP);
  private readonly encoder = new OpusScript(OPUS_RATE, 1, OpusScript.Application.VOIP);
  private readonly inbound = new Resampler(OPUS_RATE, INPUT_SAMPLE_RATE);
  private outbound: Resampler;
  private queue: Buffer[] = [];
  private queued = 0;
  private session?: SessionPort;
  private track?: MediaStreamTrack;
  private payloadType = 111;
  private timer?: NodeJS.Timeout;
  private startedAt = 0;
  private framesTicked = 0;
  private seq = Math.floor(Math.random() * 65535);
  private readonly ssrcBase = Math.floor(Math.random() * 2 ** 31);
  private talking = false;
  private turnId = -1;
  private playedMs = 0;
  private turnDone = false;
  private discarding = false;

  constructor(
    private readonly ttsSampleRate: number,
    private readonly log: Logger,
  ) {
    this.outbound = new Resampler(ttsSampleRate, OPUS_RATE);
  }

  attach(session: SessionPort): void {
    this.session = session;
  }

  start(track: MediaStreamTrack, payloadType: number): void {
    this.track = track;
    this.payloadType = payloadType;
    this.startedAt = Date.now();
    this.timer = setInterval(() => this.tick(), FRAME_MS / 2);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.session = undefined;
    this.encoder.delete();
    this.decoder.delete();
  }

  /** One Opus packet from the caller. */
  receive(payload: Buffer): void {
    if (!this.session || !payload.length) return;
    try {
      const pcm = Buffer.from(this.decoder.decode(payload));
      this.session.handleAudio(this.inbound.push(pcm));
    } catch {
      // a damaged packet: skip it
    }
  }

  onSessionMessage(message: ServerMessage): void {
    switch (message.type) {
      case "audio_start":
        this.turnId = message.turnId;
        this.playedMs = 0;
        this.turnDone = false;
        this.discarding = false;
        break;
      case "agent_done":
        if (message.turnId === this.turnId) {
          this.turnDone = true;
          this.maybeIdle();
        }
        break;
      case "clear": {
        // Barge-in: drop what hasn't been played and say how much of the turn was heard.
        const playedMs = message.turnId === this.turnId ? this.playedMs : 0;
        this.queue = [];
        this.queued = 0;
        this.discarding = true;
        this.outbound = new Resampler(this.ttsSampleRate, OPUS_RATE);
        queueMicrotask(() => this.session?.handleMessage({ type: "cleared", turnId: message.turnId, playedMs }));
        break;
      }
    }
  }

  sendAudio(chunk: Buffer): void {
    if (this.discarding || !this.track) return;
    const pcm = this.outbound.push(chunk);
    if (!pcm.length) return;
    this.queue.push(pcm);
    this.queued += pcm.length;
  }

  private tick(): void {
    // Send every frame that is due by the clock (timers drift; the clock doesn't).
    const due = Math.floor((Date.now() - this.startedAt) / FRAME_MS);
    while (this.framesTicked < due) {
      this.framesTicked++;
      const frame = this.takeFrame();
      if (!frame) {
        if (this.talking) {
          this.talking = false;
          this.maybeIdle();
        }
        continue;
      }
      this.sendFrame(frame, !this.talking);
      this.talking = true;
      this.playedMs += FRAME_MS;
    }
  }

  private takeFrame(): Buffer | undefined {
    if (this.queued === 0) return undefined;
    const frame = Buffer.alloc(FRAME_BYTES); // a short last frame is padded with silence
    let filled = 0;
    while (filled < FRAME_BYTES && this.queue.length) {
      const head = this.queue[0]!;
      const n = Math.min(head.length, FRAME_BYTES - filled);
      head.copy(frame, filled, 0, n);
      filled += n;
      if (n === head.length) this.queue.shift();
      else this.queue[0] = head.subarray(n);
    }
    this.queued -= filled;
    return frame;
  }

  private sendFrame(pcm: Buffer, marker: boolean): void {
    try {
      const payload = Buffer.from(this.encoder.encode(pcm, FRAME_SAMPLES));
      const header = new RtpHeader({
        payloadType: this.payloadType,
        sequenceNumber: (this.seq = (this.seq + 1) & 0xffff),
        timestamp: (this.framesTicked * FRAME_SAMPLES) >>> 0,
        ssrc: this.ssrcBase,
        marker,
      });
      this.track?.writeRtp(new RtpPacket(header, payload));
    } catch (err) {
      this.log.warn({ err }, "could not send WhatsApp call audio");
    }
  }

  /** Playback is idle once the turn's audio has all been sent and played. */
  private maybeIdle(): void {
    if (this.turnDone && this.queued === 0 && !this.discarding && this.turnId >= 0) {
      this.turnDone = false;
      this.session?.handleMessage({ type: "playback_idle" });
    }
  }
}

/** Resolves true when `start` calls done, false after `ms`. */
function waitFor(start: (done: () => void) => void, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), ms);
    start(() => finish(true));
  });
}
