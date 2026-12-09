import type { ToolExecution } from "../mcp/gate.js";

/**
 * Phrases that claim an action already happened. Questions and offers ("Shall I book it?",
 * "I can book that") don't match; past-tense success does.
 */
// Whatever the business does: bookings, orders, reservations, messages, refunds, sign-ups.
const DONE = "booked|scheduled|cancell?ed|rescheduled|confirmed|reserved|ordered|placed|sent|registered|refunded|renewed|submitted|processed";
const THING = "booking|appointment|reservation|order|slot|visit|table|request|ticket|refund|registration|subscription";
const ACTION_CLAIMS: RegExp[] = [
  new RegExp(`\\b(i'?ve|i have|we'?ve|we have)\\s+(now\\s+|just\\s+|already\\s+|gone ahead and\\s+)?(${DONE})\\b`, "i"),
  new RegExp(`\\b(it'?s|it is|that'?s|that is|you'?re|you are|this is)\\s+(now\\s+|all\\s+)?(${DONE})\\b`, "i"),
  new RegExp(`\\b(your|the)\\s+(${THING})\\s+(is|has been|was|got)\\s+(now\\s+)?(${DONE}|moved|changed|updated|made|done|through)\\b`, "i"),
  new RegExp(`\\b(has|have)\\s+been\\s+(${DONE})\\b`, "i"),
  /\b(booked|cancell?ed|rescheduled|reserved|ordered|placed)\s+(it|that|you|your)\b/i,
  new RegExp(`\\byour\\s+(${THING}|confirmation)\\s+(number|id|code)\\s+is\\b`, "i"),
  /(बुक|बुकिंग|कैंसल|कैन्सल|कन्फ़र्म|कन्फर्म|रीशेड्यूल|ऑर्डर|रिज़र्व|रिजर्व|प्लेस|सेंड|भेज)\s*(हो\s*(गया|गई|गयी|चुका|चुकी)|कर\s*(दिया|दी|दिये|दिए)|कर\s*दी\s*है|कर\s*दिया\s*है)/,
  /(अपॉइंटमेंट|बुकिंग|ऑर्डर|रिज़र्वेशन|टेबल)\s*(पक्की|पक्का|कन्फ़र्म|कन्फर्म)\s*(हो\s*(गया|गई|गयी)|है)/,
];

export interface GuardVerdict {
  ok: boolean;
  /** The sentence that made a claim no tool result backs. */
  claim?: string;
}

/**
 * The outcome guard: a reply may only say something was done (booked, ordered, sent, cancelled…) if a write
 * tool actually succeeded in this conversation. Cheap and deterministic, so it runs on every reply.
 */
export function checkReply(text: string, executions: readonly ToolExecution[]): GuardVerdict {
  const backed = executions.some((e) => e.write && e.status === "ok");
  if (backed) return { ok: true };
  for (const sentence of text.split(/(?<=[.!?।])\s+/)) {
    if (ACTION_CLAIMS.some((re) => re.test(sentence))) return { ok: false, claim: sentence.trim() };
  }
  return { ok: true };
}
