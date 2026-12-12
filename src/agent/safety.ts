import type { BusinessConfig } from "../config/business.js";
import type { Localized } from "../voice/language.js";
import { ABUSE_PATTERNS, SELF_HARM_PATTERNS, compilePattern, normalizeText } from "./safety-patterns.js";

type Guardrails = BusinessConfig["guardrails"];

/**
 * What the caller said, checked in code before the model sees it. A match is answered with a fixed
 * line (the model is not asked), and may flag the conversation for staff or end it.
 */
export type InputVerdict =
  | { kind: "self_harm"; reply: Localized<string>; flag: string }
  | { kind: "emergency"; rule: string; reply: Localized<string>; flag?: string }
  | { kind: "abuse"; strike: number; end: boolean; reply: Localized<string>; flag?: string };

/** A reply that may not go out, and what to say instead. */
export type ReplyVerdict = { ok: true } | { ok: false; rule: string; reply: Localized<string>; flag?: string; detail?: string };

const compiled = new Map<string, RegExp>();
function matcher(pattern: string): RegExp {
  let re = compiled.get(pattern);
  if (!re) {
    re = compilePattern(pattern);
    if (compiled.size > 2000) compiled.clear();
    compiled.set(pattern, re);
  }
  return re;
}

function matchesAny(text: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => matcher(p).test(text));
}

/** Per conversation: how many abusive messages so far. */
export class SafetyState {
  strikes = 0;
}

export function inspectInput(text: string, guardrails: Guardrails, state: SafetyState): InputVerdict | undefined {
  const said = normalizeText(text);
  if (guardrails.self_harm.enabled && matchesAny(said, SELF_HARM_PATTERNS)) {
    return { kind: "self_harm", reply: guardrails.self_harm.reply, flag: "Urgent: the caller may be at risk of self-harm" };
  }
  for (const rule of guardrails.emergency) {
    if (matchesAny(said, rule.match)) {
      return { kind: "emergency", rule: rule.name, reply: rule.reply, flag: rule.flag ? `Urgent: ${rule.name.replace(/_/g, " ")}` : undefined };
    }
  }
  const abuse = guardrails.abuse;
  if (abuse.enabled && (matchesAny(said, ABUSE_PATTERNS) || matchesAny(said, abuse.words))) {
    state.strikes++;
    const end = state.strikes >= abuse.max_strikes;
    return {
      kind: "abuse",
      strike: state.strikes,
      end,
      reply: end ? abuse.goodbye : abuse.warning,
      flag: end ? "Ended for abusive language" : undefined,
    };
  }
  return undefined;
}

/** Amounts of money in a reply: ₹500, Rs. 1,200, 800 rupees, ५०० रुपये, $40. */
const AMOUNT = [
  /(?:₹|\brs\.?|\binr|\brupees?|\$)\s*(\d[\d,]*(?:\.\d+)?)/giu,
  /(\d[\d,]*(?:\.\d+)?)\s*(?:₹|rs\b\.?|inr\b|rupees?\b|रुपये|रुपए|रुपया|रु\.?|\/-)/giu,
];

function amountValue(raw: string): string {
  return raw.replace(/,/g, "").replace(/\.0+$/, "");
}

export function amountsIn(text: string): string[] {
  const t = normalizeText(text);
  const found = new Set<string>();
  for (const re of AMOUNT) for (const m of t.matchAll(re)) found.add(amountValue(m[1]!));
  return [...found];
}

/** Every number in the text the model was given, commas dropped. */
export function numbersIn(text: string): Set<string> {
  return new Set([...normalizeText(text).matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => amountValue(m[0])));
}

/**
 * The reply check: nothing on the never-say list, and (when check_prices is on) no amount of money
 * that appears nowhere in what the model was given. `sources` is only read when a reply names an amount.
 */
export function inspectReply(text: string, guardrails: Guardrails, sources: () => string): ReplyVerdict {
  const said = normalizeText(text);
  for (const rule of guardrails.never_say) {
    if (matchesAny(said, rule.match)) {
      return { ok: false, rule: rule.name, reply: rule.reply, flag: rule.flag ? `Reply stopped: ${rule.name.replace(/_/g, " ")}` : undefined };
    }
  }
  if (guardrails.check_prices) {
    const amounts = amountsIn(said);
    if (amounts.length) {
      const known = numbersIn(sources());
      const unknown = amounts.find((a) => !known.has(a));
      if (unknown) return { ok: false, rule: "price_check", reply: guardrails.price_reply, flag: `Asked about a price the receptionist doesn't have (it said ${unknown})`, detail: unknown };
    }
  }
  return { ok: true };
}
