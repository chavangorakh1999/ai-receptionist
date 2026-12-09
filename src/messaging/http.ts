import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Logger } from "../voice/session.js";
import type { MessagingService } from "./service.js";

type Fetch = typeof fetch;

export interface MessagingRoutesOptions {
  env: NodeJS.ProcessEnv;
  log: Logger;
  /** For tests. */
  fetch?: Fetch;
}

/** Which message channels are switched on, from .env. */
export function enabledChannels(env: NodeJS.ProcessEnv): string[] {
  return [
    env.MESSAGES_API_KEY ? "messages API (/api/messages)" : "",
    env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_APP_SECRET && env.WHATSAPP_VERIFY_TOKEN ? "WhatsApp Cloud API (/webhooks/whatsapp)" : "",
    env.TWILIO_AUTH_TOKEN && env.PUBLIC_URL ? "Twilio SMS and WhatsApp (/webhooks/twilio)" : "",
  ].filter(Boolean);
}

/**
 * HTTP entry points for text channels. Each is switched on by its keys in .env and checks that a
 * request really comes from the provider (or carries your API key) before anything is answered.
 */
export async function registerMessagingRoutes(app: FastifyInstance, service: MessagingService, options: MessagingRoutesOptions): Promise<void> {
  const { env, log } = options;
  const doFetch = options.fetch ?? fetch;

  // ------------------------------------------------------------ generic messages API
  // For your own website chat, app or any provider not built in: POST the message, get the reply.
  if (env.MESSAGES_API_KEY) {
    const key = env.MESSAGES_API_KEY;
    app.post("/api/messages", async (req, reply) => {
      const auth = req.headers.authorization ?? "";
      if (!safeEqual(auth, `Bearer ${key}`)) return reply.code(401).send({ error: "missing or wrong API key" });
      const body = (req.body ?? {}) as { from?: unknown; text?: unknown; channel?: unknown };
      const channel = body.channel === "whatsapp" || body.channel === "sms" ? body.channel : "chat";
      if (typeof body.from !== "string" || !body.from.trim() || typeof body.text !== "string") {
        return reply.code(400).send({ error: "send JSON with from (a phone number or id) and text" });
      }
      const answer = await service.handle({ channel, from: body.from, text: body.text });
      if (!answer) return reply.code(204).send();
      return { reply: answer.text, conversation_id: answer.conversationId, tools: answer.tools };
    });
  }

  // ------------------------------------------------------------ WhatsApp Cloud API (Meta)
  if (env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_APP_SECRET && env.WHATSAPP_VERIFY_TOKEN) {
    const version = env.WHATSAPP_API_VERSION ?? "v23.0";
    const seen = new Set<string>(); // Meta retries deliveries: answer each message once
    const send = async (to: string, text: string) => {
      const res = await doFetch(`https://graph.facebook.com/${version}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { body: text.slice(0, 4096) } }),
      });
      if (!res.ok) log.error({ status: res.status, body: (await res.text()).slice(0, 500) }, "WhatsApp send failed");
    };

    await app.register(async (scope) => {
      // The signature covers the exact bytes Meta sent, so keep the raw body.
      scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

      // Meta calls this once when you save the webhook URL.
      scope.get("/webhooks/whatsapp", async (req, reply) => {
        const q = req.query as Record<string, string | undefined>;
        if (q["hub.mode"] === "subscribe" && q["hub.verify_token"] && safeEqual(q["hub.verify_token"], env.WHATSAPP_VERIFY_TOKEN!)) {
          return reply.type("text/plain").send(q["hub.challenge"] ?? "");
        }
        return reply.code(403).send();
      });

      scope.post("/webhooks/whatsapp", async (req, reply) => {
        const raw = req.body as Buffer;
        const expected = `sha256=${createHmac("sha256", env.WHATSAPP_APP_SECRET!).update(raw).digest("hex")}`;
        if (!safeEqual(String(req.headers["x-hub-signature-256"] ?? ""), expected)) return reply.code(401).send();
        // Answer Meta straight away; replies are sent separately.
        void reply.code(200).send();
        let payload: WhatsAppWebhook;
        try {
          payload = JSON.parse(raw.toString("utf8")) as WhatsAppWebhook;
        } catch {
          return;
        }
        for (const entry of payload.entry ?? []) {
          for (const change of entry.changes ?? []) {
            for (const m of change.value?.messages ?? []) {
              if (!m.id || !m.from || seen.has(m.id)) continue;
              seen.add(m.id);
              if (seen.size > 5000) seen.delete(seen.values().next().value!);
              void (async () => {
                try {
                  if (m.type === "text" && m.text?.body) {
                    const answer = await service.handle({ channel: "whatsapp", from: m.from!, text: m.text.body });
                    if (answer) await send(m.from!, answer.text);
                  } else if (m.type !== "reaction") {
                    await send(m.from!, service.unsupportedReply("whatsapp", m.from!));
                  }
                } catch (err) {
                  log.error({ err }, "WhatsApp message failed");
                }
              })();
            }
          }
        }
      });
    });
  }

  // ------------------------------------------------------------ Twilio (SMS, and WhatsApp via Twilio)
  if (env.TWILIO_AUTH_TOKEN && env.PUBLIC_URL) {
    const url = `${env.PUBLIC_URL.replace(/\/$/, "")}/webhooks/twilio`;
    await app.register(async (scope) => {
      scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) =>
        done(null, Object.fromEntries(new URLSearchParams(body as string))),
      );
      scope.post("/webhooks/twilio", async (req, reply) => {
        const params = (req.body ?? {}) as Record<string, string>;
        if (!safeEqual(String(req.headers["x-twilio-signature"] ?? ""), twilioSignature(env.TWILIO_AUTH_TOKEN!, url, params))) {
          return reply.code(403).send();
        }
        const from = params.From ?? "";
        const channel = from.startsWith("whatsapp:") ? "whatsapp" : "sms";
        const sender = from.replace(/^whatsapp:/, "");
        let text: string | undefined;
        if (params.Body?.trim()) text = (await service.handle({ channel, from: sender, text: params.Body }))?.text;
        else if (Number(params.NumMedia ?? 0) > 0) text = service.unsupportedReply(channel, sender);
        // Reply in the response (TwiML); Twilio sends it back on the same channel.
        return reply
          .type("text/xml")
          .send(`<?xml version="1.0" encoding="UTF-8"?><Response>${text ? `<Message>${escapeXml(text)}</Message>` : ""}</Response>`);
      });
    });
  }
}

/** Twilio's request signature: HMAC-SHA1 of the URL followed by each POST parameter (sorted), base64. */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac("sha1", authToken).update(Buffer.from(data, "utf8")).digest("base64");
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

interface WhatsAppWebhook {
  entry?: Array<{
    changes?: Array<{
      value?: { messages?: Array<{ id?: string; from?: string; type?: string; text?: { body?: string } }> };
    }>;
  }>;
}
