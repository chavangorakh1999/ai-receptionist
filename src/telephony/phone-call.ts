import { createHmac, timingSafeEqual } from "node:crypto";
import type { BusinessConfig } from "../config/business.js";
import { callerFor } from "../identity/phone.js";
import type { CallContext } from "../mcp/host.js";
import type { LocalTool } from "../mcp/toolset.js";
import type { Logger, Transport, VoiceSession } from "../voice/session.js";
import { localized } from "../voice/language.js";
import { escapeXml, type TwilioApi, type WhatsAppApi } from "./providers-api.js";
import { type MediaSocket, TwilioMediaBridge } from "./twilio-media.js";

export interface PhoneCallDeps {
  config: () => BusinessConfig;
  log: Logger;
  ttsSampleRate: number;
  /** Signs and checks the stream token (the Twilio auth token). */
  authToken: string;
  defaultCountryCode?: string;
  /** Builds the voice session for a call (shared with browser calls). */
  createSession(options: { transport: Transport; context: CallContext; extraTools: LocalTool[]; log: Logger }): VoiceSession;
  /** For transfers and SMS follow-ups. */
  twilio?: TwilioApi;
  /** For WhatsApp follow-ups (needs an approved template). */
  whatsapp?: WhatsAppApi;
  /** How long to wait for the agent's "connecting you" line before transferring anyway. */
  transferFallbackMs?: number;
}

/** The token in the TwiML <Stream>, so only streams Twilio opened for a real call are accepted. */
export function streamToken(authToken: string, callSid: string, from: string): string {
  return createHmac("sha256", authToken).update(`${callSid}:${from}`).digest("hex");
}

/** TwiML answering a call: stream it to this server, with the caller's number and a token. */
export function answerTwiml(publicUrl: string, authToken: string, call: { callSid: string; from: string; to: string }): string {
  const url = `${publicUrl.replace(/^http/, "ws").replace(/\/$/, "")}/twilio/media`;
  const param = (name: string, value: string) => `<Parameter name="${name}" value="${escapeXml(value)}"/>`;
  return (
    `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${escapeXml(url)}">` +
    param("from", call.from) +
    param("to", call.to) +
    param("token", streamToken(authToken, call.callSid, call.from)) +
    `</Stream></Connect></Response>`
  );
}

/**
 * One phone call over a Twilio media stream: identifies the caller by their number, runs the
 * voice session, transfers to a person when asked, and follows up after a missed call.
 */
export function handleTwilioMediaSocket(socket: MediaSocket, deps: PhoneCallDeps): TwilioMediaBridge {
  const bridge = new TwilioMediaBridge(socket, deps.ttsSampleRate, deps.log);
  let session: VoiceSession | undefined;
  let call: { callSid: string; from: string; to: string; context: CallContext } | undefined;
  let transfer: { reason: string; timer: NodeJS.Timeout } | undefined;
  let transferring = false;
  let finished = false;

  const finish = (reason: string) => {
    if (finished) return;
    finished = true;
    if (transfer) clearTimeout(transfer.timer);
    const s = session;
    if (!s) return;
    void s.close(reason).then(() => followUpIfMissed(s));
  };

  const followUpIfMissed = async (s: VoiceSession) => {
    const missed = deps.config().phone.missed_call;
    if (!missed || !call || transferring || s.transcript.some((m) => m.role === "user")) return;
    const config = deps.config();
    const language = s.language;
    try {
      if (missed.via === "whatsapp") {
        if (!deps.whatsapp || !missed.whatsapp_template) throw new Error("WhatsApp follow-up needs WhatsApp keys and phone.missed_call.whatsapp_template");
        await deps.whatsapp.sendTemplate(call.from.replace(/^\+/, ""), missed.whatsapp_template.name, missed.whatsapp_template.language);
      } else {
        if (!deps.twilio || !missed.message) throw new Error("SMS follow-up needs TWILIO_ACCOUNT_SID and phone.missed_call.message");
        await deps.twilio.sendSms(call.from, call.to, localized(missed.message, language, config.agent.languages[0] ?? "en"));
      }
      deps.log.info({ conversation: call.context.conversationId, via: missed.via }, "missed call: follow-up sent");
    } catch (err) {
      deps.log.error({ err }, "missed call: follow-up failed");
    }
  };

  const doTransfer = async () => {
    if (!transfer || transferring || !call) return;
    clearTimeout(transfer.timer);
    const number = deps.config().phone.transfer_to;
    transferring = true;
    try {
      if (!number || !deps.twilio) throw new Error("transfer needs phone.transfer_to and TWILIO_ACCOUNT_SID");
      deps.log.info({ conversation: call.context.conversationId, reason: transfer.reason }, "transferring the call");
      // Replacing the call's TwiML ends the stream (stop event) and dials the person.
      await deps.twilio.redirectCall(call.callSid, `<Response><Dial>${escapeXml(number)}</Dial></Response>`);
      finish("transferred");
    } catch (err) {
      transferring = false;
      transfer = undefined;
      deps.log.error({ err }, "transfer failed");
      session?.say(deps.config().phone.transfer_failed_reply);
    }
  };

  const transferTool: LocalTool = {
    name: "transfer_call",
    quiet: true,
    description:
      "Connect the caller to a person at the business. Use it when they ask for a person, when your instructions say to, or when you can't help and it can't wait. Then say one short line that you're connecting them now; the transfer starts when you finish speaking.",
    inputSchema: {
      type: "object",
      properties: { reason: { type: "string", maxLength: 200, description: "Why, in a few words (for the person who picks up)" } },
      required: ["reason"],
      additionalProperties: false,
    },
    async run(args) {
      if (!transfer) {
        transfer = { reason: String(args.reason ?? ""), timer: setTimeout(() => void doTransfer(), deps.transferFallbackMs ?? 10000) };
      }
      return {
        isError: false,
        text: JSON.stringify({ status: "ok", note: "Transfer starts as soon as you finish speaking. Say one short, warm line that you're connecting them to someone now, and nothing else." }),
      };
    },
  };

  bridge.onStart = ({ callSid, parameters }) => {
    const from = parameters.from ?? "";
    const expected = streamToken(deps.authToken, callSid, from);
    const given = parameters.token ?? "";
    if (!callSid || given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      deps.log.warn({ callSid }, "media stream refused: bad token");
      socket.close(1008, "bad token");
      return;
    }
    const config = deps.config();
    const context: CallContext = {
      conversationId: callSid,
      workspaceId: "default",
      channel: "voice",
      ...callerFor("voice", { phone: from }, { defaultCountryCode: deps.defaultCountryCode }),
    };
    call = { callSid, from, to: parameters.to ?? "", context };
    const log = (deps.log as Logger & { child?: (o: object) => Logger }).child?.({ conversation: callSid, caller: context.callerId }) ?? deps.log;
    const transport: Transport = { ...bridge.transport, close: () => (bridge.transport.close(), finish("agent hung up")) };
    session = deps.createSession({ transport, context, extraTools: config.phone.transfer_to && deps.twilio ? [transferTool] : [], log });
    bridge.attach(session);
    session.start().catch((err: Error) => {
      log.error({ err }, "could not start the phone call");
      finish("start failed");
      socket.close(1011, "start failed");
    });
  };
  // A transfer waits until the agent has finished saying "connecting you now".
  bridge.onIdle = () => {
    if (transfer && session?.currentState === "listening") void doTransfer();
  };
  bridge.onStop = () => finish(transferring ? "transferred" : "caller hung up");
  return bridge;
}
