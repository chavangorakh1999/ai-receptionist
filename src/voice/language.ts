/** "hi-IN" → "hi". */
export function baseLanguage(code: string): string {
  return code.split("-")[0]!.toLowerCase();
}

const SCRIPTS: { pattern: RegExp; languages: string[] }[] = [
  { pattern: /\p{Script=Devanagari}/u, languages: ["hi", "mr"] },
  { pattern: /\p{Script=Tamil}/u, languages: ["ta"] },
  { pattern: /\p{Script=Telugu}/u, languages: ["te"] },
  { pattern: /\p{Script=Kannada}/u, languages: ["kn"] },
  { pattern: /\p{Script=Bengali}/u, languages: ["bn"] },
  { pattern: /\p{Script=Gujarati}/u, languages: ["gu"] },
  { pattern: /\p{Script=Malayalam}/u, languages: ["ml"] },
  { pattern: /\p{Script=Gurmukhi}/u, languages: ["pa"] },
];

/**
 * Which of the business's languages the caller used. The script of the transcript decides first
 * (speech recognition writes Hindi in Devanagari); the recogniser's own language tag breaks ties,
 * e.g. Hindi vs Marathi. Returns undefined when it can't tell.
 */
export function detectLanguage(text: string, allowed: string[], sttLanguages: string[] = []): string | undefined {
  const tagged = sttLanguages.map(baseLanguage).filter((l) => allowed.includes(l));
  const letters = text.replace(/[^\p{L}]/gu, "");
  if (!letters) return mostCommon(tagged);
  for (const { pattern, languages } of SCRIPTS) {
    const count = [...letters].filter((ch) => pattern.test(ch)).length;
    if (count / letters.length < 0.3) continue;
    const candidates = languages.filter((l) => allowed.includes(l));
    return candidates.find((l) => tagged.includes(l)) ?? candidates[0] ?? mostCommon(tagged);
  }
  if (/^[\p{Script=Latin}]+$/u.test(letters)) return allowed.includes("en") ? "en" : mostCommon(tagged);
  return mostCommon(tagged);
}

function mostCommon(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** A line written per language, or one line for all languages. */
export type Localized<T> = T | Record<string, T>;

/** The version of a line for `language`, else the business's first language, else any. */
export function localized<T>(value: Localized<T>, language: string, fallback: string): T {
  if (typeof value === "string" || Array.isArray(value)) return value as T;
  const map = value as Record<string, T>;
  return map[language] ?? map[fallback] ?? (Object.values(map)[0] as T);
}
