/**
 * What goes into the logs: phone numbers are masked to their last four digits, secrets in headers
 * are hidden, and what callers and the agent said is left out unless LOG_CONVERSATION_TEXT is on.
 * (The full conversation is in the database, where RETENTION_DAYS applies; logs are often shipped elsewhere.)
 */

/** Any run of 7+ digits (spaces, dashes and a + allowed) keeps only its last four digits. */
export function maskPhones(text: string): string {
  return text.replace(/\+?\d[\d\s-]{5,}\d/g, (run) => {
    let keep = 4;
    return [...run]
      .reverse()
      .map((ch) => (/\d/.test(ch) ? (keep-- > 0 ? ch : "•") : ch))
      .reverse()
      .join("");
  });
}

const PHONE_FIELDS = ["caller", "callerId", "from", "to", "phone"];
const SECRET_HEADERS = ["authorization", "cookie", "x-twilio-signature", "x-hub-signature-256"];
const TEXT_FIELDS = ["text"];

export function showConversationText(env: Record<string, string | undefined>, isTTY: boolean): boolean {
  const v = env.LOG_CONVERSATION_TEXT?.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "on" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "off" || v === "no") return false;
  return isTTY; // on while developing at a terminal, off in production by default
}

/** Pino options for Fastify's logger. */
export function privateLogOptions(options: { showText: boolean }) {
  return {
    redact: {
      paths: [
        ...PHONE_FIELDS,
        ...(options.showText ? [] : TEXT_FIELDS),
        ...SECRET_HEADERS.map((h) => `req.headers["${h}"]`),
      ],
      censor: (value: unknown, path: string[]) => {
        const key = path.at(-1) ?? "";
        if (PHONE_FIELDS.includes(key)) return typeof value === "string" ? maskPhones(value) : value;
        if (TEXT_FIELDS.includes(key)) return typeof value === "string" ? `[${value.length} chars hidden]` : "[hidden]";
        return "[hidden]";
      },
    },
    serializers: {
      // Phone numbers can ride in query strings (the test page's ?phone=).
      req(req: { method?: string; url?: string; hostname?: string; ip?: string }) {
        return { method: req.method, url: req.url ? maskPhones(req.url) : req.url, hostname: req.hostname, remoteAddress: req.ip };
      },
    },
  };
}
