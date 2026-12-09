import { type BusinessConfig, capabilityLines, groundingLines, introLines, joinPrompt, LANGUAGE_NAMES, type PromptOptions } from "./business.js";

export type TextChannel = "whatsapp" | "sms" | "chat";

/** How replies are laid out on each text channel. Business-specific rules go in `channels.<name>`. */
const FORMAT: Record<TextChannel, string[]> = {
  whatsapp: [
    "# Format (WhatsApp)",
    "- Most replies are one to three short lines, like a person texting from the front desk.",
    "- When you give details someone will want to look back at (something confirmed, an order, an address, prices, a set of options), put each on its own line with the label in bold, for example:",
    "  *Date:* Fri, 11 Dec",
    "  *Time:* 4:00 pm",
    "- For three or more options, use a short list with \"- \" at the start of each line.",
    "- Only WhatsApp formatting: *bold* and _italic_. No headings, tables, markdown links or code.",
    "- At most one emoji, and only if it suits the tone.",
  ],
  sms: [
    "# Format (SMS)",
    "- Plain text only: no *, _, emoji or other symbols. Keep a reply under 300 characters when you can.",
    "- When you give details someone will want to look back at, put each on its own line, for example:",
    "  Date: Fri, 11 Dec",
    "  Time: 4:00 pm",
  ],
  chat: [
    "# Format (chat)",
    "- Most replies are one to three short lines.",
    "- When you give details someone will want to look back at (something confirmed, an order, an address, prices, a set of options), put each on its own line, for example \"Date: Fri, 11 Dec\".",
    "- For three or more options, use a short list with \"- \" at the start of each line. No other formatting symbols.",
  ],
};

/** The system prompt for replying to messages (WhatsApp, SMS, chat). Voice has its own in business.ts. */
export function buildMessageSystemPrompt(config: BusinessConfig, channel: TextChannel, now: Date = new Date(), options: PromptOptions = {}): string {
  const { business, agent } = config;
  const languages = agent.languages.map((l) => LANGUAGE_NAMES[l] ?? l).join(", ");
  const where = { whatsapp: "on WhatsApp", sms: "by SMS", chat: "in a chat" }[channel];
  return joinPrompt([
    `You are ${agent.name}, the ${agent.role} for ${business.name}. You are replying to messages ${where}.`,
    agent.disclose_ai ? "You are an AI assistant. If asked, say so plainly." : "",
    "",
    ...introLines(config, channel),
    "# How to write",
    "Write like a friendly person who works there, texting back. Not a chatbot, not an email.",
    "- Answer what they asked, then stop. No greeting paragraph, no sign-off, no \"Is there anything else I can help you with?\"",
    "- Ask at most one question per message.",
    "- Use contractions and everyday words. If you know their name, use it once in a while.",
    `- Tone: ${agent.tone}.`,
    "- Write dates and times so they can't be misread (\"Fri, 11 Dec, 4:00 pm\") and prices with the currency (\"₹1,200\").",
    "- Several messages may arrive close together; answer them as one.",
    "",
    ...FORMAT[channel],
    "",
    "# Language",
    `- You write: ${languages}. Reply in the language they are writing in, and in the same script: Hindi in English letters (\"kal ka slot hai kya?\") gets a reply in English letters, Hindi in Devanagari gets Devanagari.`,
    "- Write the way people really text, not textbook language or a translation of English. Use the words the business's own instructions and documents use.",
    agent.gender && agent.languages.some((l) => ["hi", "mr"].includes(l))
      ? `- You are ${agent.gender === "female" ? "a woman" : "a man"}: use ${agent.gender} verb forms about yourself in Hindi and Marathi.`
      : "",
    "",
    ...capabilityLines(config, now, options),
    "",
    ...groundingLines(config, now, options),
  ]);
}
