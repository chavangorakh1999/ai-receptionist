import type { ClientMessage, Logger, ServerMessage, Transport } from "../voice/session.js";
import { INPUT_SAMPLE_RATE } from "../voice/session.js";
import { mulawToPcm16, pcm16ToMulaw, Resampler } from "./audio.js";

const PHONE_RATE = 8000;

/** The little of a WebSocket the bridge needs. */
export interface MediaSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** What the voice session needs from the bridge's side. */
export interface SessionPort {
  handleAudio(chunk: Buffer): void;
  handleMessage(message: ClientMessage): void;
}

export interface StreamStart {
  streamSid: string;
  callSid: string;
  parameters: Record<string, string>;
}

/**
 * Connects a phone call carried by Twilio Media Streams to a VoiceSession.
 *
 * Twilio sends the caller's audio as 8 kHz μ-law and plays what we send back. To know what the
 * caller actually heard (for barge-in) and when playback ended, every chunk we send is followed
 * by a numbered mark; Twilio echoes a mark once the audio before it has played.
 */
export class TwilioMediaBridge {
  private streamSid?: string;
  private session?: SessionPort;
  private readonly inbound = new Resampler(PHONE_RATE, INPUT_SAMPLE_RATE);
  private outbound: Resampler;
  private markSeq = 0;
  private readonly pending = new Map<string, { turnId: number; ms: number }>();
  private turnId = -1;
  private sentMs = 0;
  private playedMs = 0;
  /** After a clear, audio still on its way from the TTS for that turn is dropped. */
  private discarding = false;
  private closed = false;

  /** Called once Twilio says which call this is. */
  onStart?: (start: StreamStart) => void;
  /** The caller hung up (or the call was redirected, e.g. a transfer). */
  onStop?: () => void;
  /** Every time playback goes idle, after the session has been told. */
  onIdle?: () => void;

  constructor(
    private readonly socket: MediaSocket,
    private readonly ttsSampleRate: number,
    private readonly log: Logger,
  ) {
    this.outbound = new Resampler(ttsSampleRate, PHONE_RATE);
  }

  attach(session: SessionPort): void {
    this.session = session;
  }

  /** The Transport to give the VoiceSession. */
  readonly transport: Transport = {
    sendJson: (message: ServerMessage) => this.onSessionMessage(message),
    sendAudio: (chunk: Buffer) => this.sendAudio(chunk),
    close: () => this.hangUp(),
  };

  /** A message from Twilio (text frame). */
  handle(raw: string): void {
    let msg: TwilioMessage;
    try {
      msg = JSON.parse(raw) as TwilioMessage;
    } catch {
      return;
    }
    switch (msg.event) {
      case "start":
        this.streamSid = msg.start?.streamSid ?? msg.streamSid;
        this.onStart?.({ streamSid: this.streamSid ?? "", callSid: msg.start?.callSid ?? "", parameters: msg.start?.customParameters ?? {} });
        break;
      case "media":
        if (msg.media?.payload && (msg.media.track ?? "inbound") === "inbound") {
          this.session?.handleAudio(this.inbound.push(mulawToPcm16(Buffer.from(msg.media.payload, "base64"))));
        }
        break;
      case "mark":
        this.onMark(msg.mark?.name ?? "");
        break;
      case "stop":
        this.closed = true;
        this.onStop?.();
        break;
    }
  }

  /** Twilio closed the socket without a stop event. */
  socketClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.onStop?.();
  }

  private onSessionMessage(message: ServerMessage): void {
    switch (message.type) {
      case "audio_start":
        this.turnId = message.turnId;
        this.sentMs = 0;
        this.playedMs = 0;
        this.discarding = false;
        break;
      case "clear": {
        // Barge-in: drop what Twilio has buffered and report how much of this turn was heard.
        this.send({ event: "clear", streamSid: this.streamSid });
        const playedMs = message.turnId === this.turnId ? this.playedMs : 0;
        this.discarding = true;
        this.pending.clear();
        this.outbound = new Resampler(this.ttsSampleRate, PHONE_RATE);
        queueMicrotask(() => this.session?.handleMessage({ type: "cleared", turnId: message.turnId, playedMs }));
        break;
      }
    }
  }

  private sendAudio(chunk: Buffer): void {
    if (this.discarding || !this.streamSid || this.closed) return;
    const pcm = this.outbound.push(chunk);
    if (!pcm.length) return;
    this.send({ event: "media", streamSid: this.streamSid, media: { payload: pcm16ToMulaw(pcm).toString("base64") } });
    this.sentMs += pcm.length / 2 / (PHONE_RATE / 1000);
    const name = `m${++this.markSeq}`;
    this.pending.set(name, { turnId: this.turnId, ms: this.sentMs });
    this.send({ event: "mark", streamSid: this.streamSid, mark: { name } });
  }

  private onMark(name: string): void {
    const mark = this.pending.get(name);
    if (!mark) return; // cleared, or not ours
    this.pending.delete(name);
    if (mark.turnId === this.turnId) this.playedMs = mark.ms;
    if (this.pending.size === 0 && !this.discarding) {
      this.session?.handleMessage({ type: "playback_idle" });
      this.onIdle?.();
    }
  }

  private hangUp(): void {
    if (this.closed) return;
    this.closed = true;
    // Ending the stream ends <Connect>; with nothing after it in the TwiML, Twilio hangs up.
    this.socket.close(1000, "call ended");
  }

  private send(message: object): void {
    if (this.closed) return;
    try {
      this.socket.send(JSON.stringify(message));
    } catch (err) {
      this.log.warn({ err }, "could not send to Twilio");
    }
  }
}

interface TwilioMessage {
  event: "connected" | "start" | "media" | "mark" | "stop" | "dtmf";
  streamSid?: string;
  start?: { streamSid?: string; callSid?: string; customParameters?: Record<string, string> };
  media?: { payload?: string; track?: string };
  mark?: { name?: string };
}
