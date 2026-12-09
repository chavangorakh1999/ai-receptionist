import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { twilioSignature } from "../messaging/http.js";
import type { Logger } from "../voice/session.js";
import { answerTwiml, handleTwilioMediaSocket, type PhoneCallDeps } from "./phone-call.js";

/**
 * Phone calls through Twilio. Point your number's "A call comes in" webhook at
 * PUBLIC_URL/webhooks/twilio/voice; the answer streams the call to PUBLIC_URL/twilio/media.
 * On when TWILIO_AUTH_TOKEN and PUBLIC_URL are set.
 */
export async function registerPhoneRoutes(
  app: FastifyInstance,
  options: { env: NodeJS.ProcessEnv; log: Logger; deps: (env: NodeJS.ProcessEnv) => PhoneCallDeps },
): Promise<void> {
  const { env, log } = options;
  if (!env.TWILIO_AUTH_TOKEN || !env.PUBLIC_URL) return;
  const authToken = env.TWILIO_AUTH_TOKEN;
  const publicUrl = env.PUBLIC_URL.replace(/\/$/, "");
  const deps = options.deps(env);

  await app.register(async (scope) => {
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) =>
      done(null, Object.fromEntries(new URLSearchParams(body as string))),
    );
    scope.post("/webhooks/twilio/voice", async (req, reply) => {
      const params = (req.body ?? {}) as Record<string, string>;
      const expected = twilioSignature(authToken, `${publicUrl}/webhooks/twilio/voice`, params);
      const given = String(req.headers["x-twilio-signature"] ?? "");
      if (given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return reply.code(403).send();
      log.info({ callSid: params.CallSid, from: params.From }, "incoming phone call");
      return reply.type("text/xml").send(answerTwiml(publicUrl, authToken, { callSid: params.CallSid ?? "", from: params.From ?? "", to: params.To ?? "" }));
    });
  });

  app.get("/twilio/media", { websocket: true }, (socket) => {
    const bridge = handleTwilioMediaSocket(socket, deps);
    socket.on("message", (data, isBinary) => {
      if (!isBinary) bridge.handle(data.toString());
    });
    socket.on("close", () => bridge.socketClosed());
  });
}
