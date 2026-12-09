import { describe, expect, it } from "vitest";
import { buildVoiceSystemPrompt, parseBusinessConfig, sttLanguage } from "../src/config/business.js";
import { SentenceChunker } from "../src/voice/sentence-chunker.js";
import { testConfig } from "./helpers.js";

function chunkAll(text: string, deltaSize = 3): string[] {
  const chunker = new SentenceChunker();
  const out: string[] = [];
  for (let i = 0; i < text.length; i += deltaSize) out.push(...chunker.push(text.slice(i, i + deltaSize)));
  out.push(...chunker.flush());
  return out;
}

describe("SentenceChunker", () => {
  it("emits sentences as soon as they complete", () => {
    const chunker = new SentenceChunker();
    expect(chunker.push("We open at ten. We")).toEqual(["We open at ten."]);
    expect(chunker.flush()).toEqual(["We"]);
  });

  it("does not split decimals, abbreviations or initials", () => {
    const text = "Dr. Sharma charges 1.5 thousand. A. Kulkarni is in on Fridays. Call us!";
    expect(chunkAll(text)).toEqual(["Dr. Sharma charges 1.5 thousand.", "A. Kulkarni is in on Fridays. Call us!"]);
  });

  it("splits on the Devanagari danda", () => {
    expect(chunkAll("नमस्ते, शर्मा डेंटल क्लिनिक में आपका स्वागत है। मैं आपकी कैसे मदद कर सकती हूँ?")).toEqual([
      "नमस्ते, शर्मा डेंटल क्लिनिक में आपका स्वागत है।",
      "मैं आपकी कैसे मदद कर सकती हूँ?",
    ]);
  });

  it("breaks very long sentences at a comma", () => {
    const long = `${"word ".repeat(30)}and, ${"more ".repeat(30)}end.`;
    const chunks = chunkAll(long, 5);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(220);
  });

  it("waits for a few words before emitting the first chunk", () => {
    const chunker = new SentenceChunker();
    expect(chunker.push("Sure. Let me explain the options we have. ")).toEqual(["Sure. Let me explain the options we have."]);
  });
});

describe("business config", () => {
  it("rejects a config without a greeting, with a readable path", () => {
    expect(() => parseBusinessConfig({ version: 1, business: { name: "X", description: "A small test business that answers phone calls from customers." }, agent: {} })).toThrow(/agent\.greeting/);
  });

  it("uses multilingual STT when several languages are configured", () => {
    expect(sttLanguage(testConfig())).toBe("multi");
  });

  it("puts business facts and voice rules into the prompt", () => {
    const prompt = buildVoiceSystemPrompt(testConfig(), new Date("2026-12-08T06:00:00Z"));
    expect(prompt).toContain("Test Clinic");
    expect(prompt).toContain("Cleaning costs 1,200 rupees.");
    expect(prompt).toContain("Mon-Sat: 10-8");
    expect(prompt).toContain("Never use lists, markdown");
    expect(prompt).toContain("Devanagari");
  });
});

describe("the business folder", () => {
  it("loads business/business.yaml and builds a prompt led by the business's own description and instructions", async () => {
    const { loadBusinessConfig, buildVoiceSystemPrompt } = await import("../src/config/business.js");
    const { businessPaths } = await import("../src/config/paths.js");
    const paths = businessPaths(process.cwd(), {});
    expect(paths.config).toMatch(/business[\\/]business\.yaml$/);
    const config = loadBusinessConfig(paths.config);
    const prompt = buildVoiceSystemPrompt(config);
    expect(prompt.indexOf(`# About ${config.business.name}`)).toBeLessThan(prompt.indexOf("# How to speak"));
    expect(prompt.indexOf(`# How ${config.business.name} wants you to work`)).toBeLessThan(prompt.indexOf("# How to speak"));
  });

  it("works for any kind of business, and requires a description", async () => {
    const { parseBusinessConfig, buildVoiceSystemPrompt } = await import("../src/config/business.js");
    const config = parseBusinessConfig({
      version: 1,
      business: { name: "Spice Route", description: "A North Indian restaurant in Bandra. People call to reserve tables, ask about the menu or order for delivery." },
      agent: { name: "Arjun", role: "reservations host", greeting: "Spice Route, Arjun here!" },
      instructions: "- Ask how many people and what time.\n- Mention the rooftop is open after 7 pm.",
    });
    const prompt = buildVoiceSystemPrompt(config, new Date(), { hasTools: false });
    expect(prompt).toContain("You are Arjun, the reservations host for Spice Route.");
    expect(prompt).toContain("Mention the rooftop is open after 7 pm.");
    expect(prompt).not.toMatch(/clinic|doctor|dentist|patient|appointment/i);
    expect(() => parseBusinessConfig({ version: 1, business: { name: "X" }, agent: { greeting: "Hi" } })).toThrow(/description/);
  });
});
