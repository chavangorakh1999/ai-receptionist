import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { InboxError, type MessagingService } from "../messaging/service.js";
import type { ConversationStore, InboxView } from "../store/index.js";
import type { Logger } from "../voice/session.js";

const COOKIE = "rx_inbox";
const SESSION_DAYS = 14;

export interface InboxOptions {
  store: ConversationStore;
  messaging: MessagingService;
  /** INBOX_PASSWORD: staff sign in with it. The inbox is off without one. */
  password: string;
  log: Logger;
  /** Set the cookie's Secure flag (on when PUBLIC_URL is https). */
  secureCookie?: boolean;
  now?: () => number;
}

/**
 * The staff inbox: every conversation, live, with the ones that want a person on top. Staff can
 * take over a WhatsApp, SMS or chat conversation (the agent goes quiet), reply on its channel and
 * hand it back. Page at /inbox; JSON API under /api/inbox; sign-in with INBOX_PASSWORD.
 */
export async function registerInboxRoutes(app: FastifyInstance, options: InboxOptions): Promise<void> {
  const { store, messaging, log } = options;
  const now = options.now ?? Date.now;
  // The cookie is signed with a key derived from the password, so changing the password signs everyone out.
  const key = createHmac("sha256", options.password).update("receptionist inbox v1").digest();
  const attempts = new Map<string, number[]>();

  const sign = (payload: string) => createHmac("sha256", key).update(payload).digest("base64url");
  const makeToken = (name: string) => {
    const payload = Buffer.from(JSON.stringify({ name, exp: now() + SESSION_DAYS * 86400000, n: randomBytes(6).toString("hex") })).toString("base64url");
    return `${payload}.${sign(payload)}`;
  };
  const staffFrom = (req: FastifyRequest): string | undefined => {
    const token = cookies(req.headers.cookie)[COOKIE];
    if (!token) return undefined;
    const [payload, mac] = token.split(".");
    if (!payload || !mac || !safeEqual(mac, sign(payload))) return undefined;
    try {
      const { name, exp } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { name: string; exp: number };
      return exp > now() && typeof name === "string" ? name : undefined;
    } catch {
      return undefined;
    }
  };
  const cookie = (value: string, maxAge: number) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${options.secureCookie ? "; Secure" : ""}`;

  app.get("/inbox", (_req, reply) => reply.sendFile("inbox.html"));

  app.post("/api/inbox/login", async (req, reply) => {
    const ip = req.ip;
    const recent = (attempts.get(ip) ?? []).filter((t) => t > now() - 10 * 60000);
    if (recent.length >= 10) return reply.code(429).send({ error: "Too many attempts. Try again in a few minutes." });
    const body = (req.body ?? {}) as { password?: unknown; name?: unknown };
    const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ").slice(0, 40) : "";
    if (typeof body.password !== "string" || !safeEqual(body.password, options.password)) {
      attempts.set(ip, [...recent, now()]);
      log.warn({ ip }, "inbox sign-in failed");
      return reply.code(401).send({ error: "Wrong password." });
    }
    if (!name) return reply.code(400).send({ error: "Enter your name, so customers' conversations show who replied." });
    attempts.delete(ip);
    log.info({ staff: name }, "inbox sign-in");
    return reply.header("set-cookie", cookie(makeToken(name), SESSION_DAYS * 86400)).send({ name });
  });

  app.post("/api/inbox/logout", async (_req, reply) => reply.header("set-cookie", cookie("", 0)).send({ ok: true }));

  await app.register(async (scope) => {
    scope.addHook("onRequest", async (req, reply) => {
      const staff = staffFrom(req);
      if (!staff) return reply.code(401).send({ error: "Sign in to the inbox." });
      (req as FastifyRequest & { staff: string }).staff = staff;
    });
    const staffOf = (req: FastifyRequest) => (req as FastifyRequest & { staff: string }).staff;
    const fail = (reply: FastifyReply, err: unknown) => {
      if (err instanceof InboxError) return reply.code(err.statusCode).send({ error: err.message });
      log.error({ err }, "inbox action failed");
      return reply.code(502).send({ error: err instanceof Error ? err.message : "Something went wrong." });
    };

    scope.get("/api/inbox/me", async (req) => ({ name: staffOf(req) }));

    scope.get("/api/inbox/conversations", async (req) => {
      const q = req.query as { view?: string; limit?: string };
      const view: InboxView = q.view === "needs_person" || q.view === "open" ? q.view : "all";
      const conversations = await store.inbox({ view, limit: Number(q.limit ?? 50) || 50 });
      return { conversations: conversations.map((c) => ({ ...c, live: messaging.status(c.id).open || liveCall(c, now()) })) };
    });

    scope.get("/api/inbox/conversations/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      const c = await store.get(id, { exact: true });
      if (!c) return reply.code(404).send({ error: "No such conversation." });
      const status = messaging.status(id);
      const text = c.channel === "whatsapp" || c.channel === "sms" || c.channel === "chat";
      return {
        ...c,
        live: status.open || liveCall(c, now()),
        canReply: text && status.canReply,
        staff: status.staff,
        // Only what was said, plus staff notes; tool plumbing is shown separately.
        transcript: c.transcript
          .filter((m) => (m.role === "user" || m.role === "assistant" || (m.role === "system" && /from the team/.test(m.content))) && m.content.trim())
          .map((m) => ({ role: m.role, content: m.role === "system" ? staffNote(m.content) : m.content, ...(m.name?.startsWith("staff:") ? { staff: m.name.slice(6) } : {}) })),
      };
    });

    scope.post("/api/inbox/conversations/:id/takeover", async (req, reply) => {
      try {
        return await messaging.takeOver((req.params as { id: string }).id, staffOf(req));
      } catch (err) {
        return fail(reply, err);
      }
    });

    scope.post("/api/inbox/conversations/:id/reply", async (req, reply) => {
      const text = (req.body as { text?: unknown } | undefined)?.text;
      if (typeof text !== "string") return reply.code(400).send({ error: "Send { text }." });
      try {
        return await messaging.staffReply((req.params as { id: string }).id, text, staffOf(req));
      } catch (err) {
        return fail(reply, err);
      }
    });

    scope.post("/api/inbox/conversations/:id/release", async (req, reply) => {
      try {
        await messaging.release((req.params as { id: string }).id, staffOf(req));
        return { ok: true };
      } catch (err) {
        return fail(reply, err);
      }
    });

    // Live updates: the id of each conversation that changes; the page refetches what it shows.
    scope.get("/api/inbox/events", (req, reply) => {
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
      res.write(": connected\n\n");
      const unsubscribe = store.subscribe((id) => res.write(`data: ${JSON.stringify({ id })}\n\n`));
      const ping = setInterval(() => res.write(": ping\n\n"), 25000);
      req.raw.on("close", () => {
        clearInterval(ping);
        unsubscribe();
      });
    });
  });
}

/** A call still going: not ended, and active within the longest a call can last (a crashed server never ends its calls). */
function liveCall(c: { channel: string; endedAt?: Date; updatedAt?: Date; startedAt: Date }, now: number): boolean {
  return (c.channel === "voice" || c.channel === "web") && !c.endedAt && now - (c.updatedAt ?? c.startedAt).getTime() < 2 * 3600000;
}

/** The notes written for the agent ("… has handed the conversation back to you"), as staff should read them. */
function staffNote(note: string): string {
  const took = /^(.+?) from the team took over/.exec(note);
  if (took) return `${took[1]} took over from the agent`;
  const back = /^(.+?) from the team has handed the conversation back/.exec(note);
  if (back) return `${back[1]} handed the conversation back to the agent`;
  return note;
}

function cookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function safeEqual(a: string, b: string): boolean {
  const x = createHmac("sha256", "cmp").update(a).digest();
  const y = createHmac("sha256", "cmp").update(b).digest();
  return timingSafeEqual(x, y);
}
