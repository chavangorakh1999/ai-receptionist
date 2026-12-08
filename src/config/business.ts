import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

const BusinessSchema = z.object({
  version: z.literal(1),
  business: z.object({
    name: z.string().min(1),
    description: z.string().default(""),
    timezone: z.string().default("Asia/Kolkata"),
    address: z.string().optional(),
    phone: z.string().optional(),
    hours: z.record(z.string(), z.string()).default({}),
    holidays: z.array(z.string()).default([]),
  }),
  agent: z.object({
    name: z.string().default("the receptionist"),
    languages: z.array(z.string()).min(1).default(["en"]),
    tone: z.string().default("warm, concise, professional"),
    greeting: z.string().min(1),
    disclose_ai: z.boolean().default(true),
    goals: z.array(z.string()).default([]),
    never: z.array(z.string()).default([]),
  }),
  /** Free-form facts: services, prices, policies. Phase 2 replaces this with the knowledge folder. */
  facts: z.string().default(""),
  voice: z
    .object({
      /** "auto" picks "multi" when several languages are configured. */
      stt_language: z.string().default("auto"),
      /** Words the caller must say over the agent before it stops talking. */
      barge_in_min_words: z.number().int().min(1).default(2),
      /** Silence after the agent finishes before a reprompt, in ms. */
      silence_reprompt_ms: z.number().int().min(2000).default(9000),
      reprompt: z.string().default("Are you still there?"),
      goodbye: z.string().default("I'll hang up now. Please call again any time. Goodbye!"),
      /** Spoken when the agent cannot produce a reply (LLM error or timeout). */
      error_reply: z.string().default("Sorry, I'm having a little trouble right now. Could you please say that again?"),
    })
    .default({
      stt_language: "auto",
      barge_in_min_words: 2,
      silence_reprompt_ms: 9000,
      reprompt: "Are you still there?",
      goodbye: "I'll hang up now. Please call again any time. Goodbye!",
      error_reply: "Sorry, I'm having a little trouble right now. Could you please say that again?",
    }),
});

export type BusinessConfig = z.infer<typeof BusinessSchema>;

export function parseBusinessConfig(raw: unknown): BusinessConfig {
  const result = BusinessSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid business config:\n${issues}`);
  }
  return result.data;
}

export function loadBusinessConfig(path: string): BusinessConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`Cannot read business config at ${path}: ${(err as Error).message}`);
  }
  return parseBusinessConfig(parse(text));
}

export function sttLanguage(config: BusinessConfig): string {
  const configured = config.voice.stt_language;
  if (configured !== "auto") return configured;
  return config.agent.languages.length > 1 ? "multi" : (config.agent.languages[0] ?? "en");
}

const LANGUAGE_NAMES: Record<string, string> = {
  en: "English",
  hi: "Hindi",
  mr: "Marathi",
  ta: "Tamil",
  te: "Telugu",
  kn: "Kannada",
  bn: "Bengali",
  gu: "Gujarati",
  es: "Spanish",
  fr: "French",
  de: "German",
};

/** Builds the voice-channel system prompt from the business config. */
export function buildVoiceSystemPrompt(config: BusinessConfig, now: Date = new Date()): string {
  const { business, agent } = config;
  const languages = agent.languages.map((l) => LANGUAGE_NAMES[l] ?? l).join(", ");
  const hours = Object.entries(business.hours)
    .map(([days, time]) => `${days}: ${time}`)
    .join("; ");
  const localTime = now.toLocaleString("en-IN", {
    timeZone: business.timezone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  return [
    `You are ${agent.name}, the phone receptionist for ${business.name}. You are speaking on a live voice call.`,
    agent.disclose_ai ? "You are an AI assistant. If asked, say so plainly." : "",
    "",
    "# How to speak",
    "- Reply in 1 or 2 short sentences. This is speech, not text.",
    "- Never use lists, markdown, emoji, URLs or special characters.",
    "- Say times, dates, prices and numbers the way a person would say them aloud.",
    "- Ask at most one question at a time.",
    `- Tone: ${agent.tone}.`,
    `- You can speak: ${languages}. Reply in the language the caller uses. Write Hindi and Marathi in Devanagari script.`,
    "- If the caller interrupted you, do not repeat what you already said; respond to what they said.",
    "",
    "# What you can do on this call",
    ...agent.goals.map((g) => `- ${g}`),
    "- You cannot book, change or cancel anything yet. Instead, take the caller's name, phone number and reason, and say a staff member will call back.",
    "",
    "# Never",
    "- Never invent facts, prices, availability or policies. If something is not below, say you are not sure and offer to take a message.",
    ...agent.never.map((n) => `- ${n}`),
    "",
    "# Business facts",
    `Name: ${business.name}`,
    business.description ? `About: ${business.description}` : "",
    business.address ? `Address: ${business.address}` : "",
    business.phone ? `Phone: ${business.phone}` : "",
    hours ? `Opening hours: ${hours}` : "",
    business.holidays.length ? `Closed on: ${business.holidays.join(", ")}` : "",
    `Current local time: ${localTime} (${business.timezone})`,
    config.facts ? `\n${config.facts.trim()}` : "",
  ]
    .filter((line, i, all) => line !== "" || all[i - 1] !== "")
    .join("\n")
    .trim();
}
