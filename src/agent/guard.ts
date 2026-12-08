import type { ToolExecution } from "../mcp/gate.js";

/**
 * Phrases that claim an action already happened. Questions and offers ("Shall I book it?",
 * "I can book that") don't match; past-tense success does.
 */
const ACTION_CLAIMS: RegExp[] = [
  /\b(i'?ve|i have|we'?ve|we have)\s+(now\s+|just\s+|gone ahead and\s+)?(booked|scheduled|cancell?ed|rescheduled|confirmed|moved|changed)\b/i,
  /\b(it'?s|it is|that'?s|that is|you'?re|you are|this is)\s+(now\s+|all\s+)?(booked|scheduled|cancell?ed|rescheduled|confirmed)\b/i,
  /\b(your|the)\s+(booking|appointment|slot|visit)\s+(is|has been|was|got)\s+(now\s+)?(booked|confirmed|scheduled|cancell?ed|rescheduled|made|done)\b/i,
  /\b(has|have)\s+been\s+(booked|scheduled|cancell?ed|rescheduled|confirmed)\b/i,
  /\b(booked|cancell?ed|rescheduled)\s+(it|that|you|your)\b/i,
  /\byour\s+(booking|confirmation)\s+(number|id|code)\s+is\b/i,
  /(बुक|बुकिंग|कैंसल|कैन्सल|कन्फ़र्म|कन्फर्म|रीशेड्यूल)\s*(हो\s*(गया|गई|गयी|चुका|चुकी)|कर\s*(दिया|दी|दिये|दिए)|कर\s*दी\s*है|कर\s*दिया\s*है)/,
  /(अपॉइंटमेंट|बुकिंग)\s*(पक्की|पक्का|कन्फ़र्म|कन्फर्म)\s*(हो\s*(गया|गई|गयी)|है)/,
];

export interface GuardVerdict {
  ok: boolean;
  /** The sentence that made a claim no tool result backs. */
  claim?: string;
}

/**
 * The outcome guard: a reply may only say a booking, cancellation or change happened if a write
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
