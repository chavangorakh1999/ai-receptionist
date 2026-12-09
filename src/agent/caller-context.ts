import type { ConversationDetail, Member } from "../store/index.js";
import { LANGUAGE_NAMES } from "../config/business.js";

const MAX_CHARS = 2400;
const EXCHANGE_MESSAGES = 6;

/**
 * A short recap of a caller's earlier calls for the system prompt: when, in which language, what
 * tools actually did, and the end of what was said. Only that caller's calls are passed in.
 */
export function callerRecap(calls: readonly ConversationDetail[], timezone: string): string | undefined {
  const blocks: string[] = [];
  for (const call of calls) {
    const when = dateTime(call.startedAt, timezone);
    const who = call.memberName ? `with ${call.memberName}` : "they didn't say who";
    const lines = [
      `- ${CHANNEL_LABELS[call.channel] ?? "Conversation"} on ${when}, ${who}${call.language ? ` (${LANGUAGE_NAMES[call.language] ?? call.language})` : ""}${call.endReason ? `, ended: ${call.endReason}` : ""}`,
    ];

    const actions = call.toolExecutions.filter((e) => e.status === "ok" || e.status === "unknown");
    const done = actions.filter((e) => e.status === "ok" && e.write);
    const unsure = actions.filter((e) => e.status === "unknown");
    for (const e of done) lines.push(`  Done: ${e.tool} ${compact(e.args)}`);
    for (const e of unsure) lines.push(`  Not sure it went through: ${e.tool} ${compact(e.args)}`);

    const said = call.transcript.filter((m) => (m.role === "user" || m.role === "assistant") && m.content.trim());
    if (said.length) {
      lines.push(said.length > EXCHANGE_MESSAGES ? "  End of the conversation:" : "  Conversation:");
      for (const m of said.slice(-EXCHANGE_MESSAGES)) lines.push(`    ${m.role === "user" ? "Caller" : "You"}: ${truncate(m.content, 160)}`);
    }
    blocks.push(lines.join("\n"));
  }
  if (!blocks.length) return undefined;
  // Newest first; drop older calls rather than cutting one in half.
  let recap = "";
  for (const block of blocks) {
    if (recap && recap.length + block.length + 1 > MAX_CHARS) break;
    recap = recap ? `${recap}\n${block}` : block.slice(0, MAX_CHARS);
  }
  return recap;
}

/**
 * Everything the agent is told about a returning number: who is known on it (a family can share a
 * phone) and a recap of the latest conversations, by call or message.
 */
export function callerNotes(members: readonly Member[], calls: readonly ConversationDetail[], timezone: string): string | undefined {
  const recap = callerRecap(calls, timezone);
  if (!members.length && !recap) return undefined;
  const people = members.map(
    (m) => `${m.name}${m.relation ? ` (${m.relation})` : ""}: ${m.calls} conversation${m.calls === 1 ? "" : "s"}, last ${dateTime(m.lastSeenAt, timezone, false)}`,
  );
  return [
    people.length ? `People known on this number:\n${people.map((p) => `- ${p}`).join("\n")}` : "No one on this number has said their name yet.",
    recap ? `\nLatest conversations, newest first:\n${recap}` : "",
  ]
    .join("\n")
    .trim();
}

const CHANNEL_LABELS: Record<string, string> = {
  voice: "Call",
  web: "Call",
  whatsapp: "WhatsApp chat",
  sms: "SMS",
};

function dateTime(at: Date, timezone: string, withTime = true): string {
  return at.toLocaleString("en-IN", {
    timeZone: timezone,
    day: "numeric",
    month: "short",
    year: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
  });
}

function compact(args: Record<string, unknown>): string {
  return truncate(
    Object.entries(args)
      .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(", "),
    200,
  );
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
