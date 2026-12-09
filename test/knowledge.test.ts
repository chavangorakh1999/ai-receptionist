import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildVoiceSystemPrompt, parseBusinessConfig } from "../src/config/business.js";
import { chunkCsv, chunkText, KnowledgeBase, loadKnowledge } from "../src/knowledge/index.js";
import { searchKnowledgeTool } from "../src/knowledge/tool.js";
import { ToolGate } from "../src/mcp/gate.js";
import { ToolSet } from "../src/mcp/toolset.js";
import type { LLMProvider, LLMStreamOptions, ToolCall } from "../src/sdk/types.js";
import { VoiceSession } from "../src/voice/session.js";
import { FakeSTT, FakeTTS, RecordingTransport, silentLogger, waitFor } from "./helpers.js";

describe("knowledge loading", () => {
  it("keeps markdown headings with their paragraphs", () => {
    const chunks = chunkText("faq.md", "# FAQ\n\n## Parking\nTwo-wheelers in front.\n\n## Children\nFrom age 3.");
    expect(chunks).toEqual([
      { source: "faq.md", title: "FAQ › Parking", text: "Two-wheelers in front." },
      { source: "faq.md", title: "FAQ › Children", text: "From age 3." },
    ]);
  });

  it("turns CSV rows into labelled lines, quotes and commas included", () => {
    const [chunk] = chunkCsv("prices.csv", 'Treatment,Price,Notes\nCleaning,"1,200",\nCrown,"from 8,000","Per tooth, ceramic"\n');
    expect(chunk!.text).toBe("Treatment: Cleaning; Price: 1,200\nTreatment: Crown; Price: from 8,000; Notes: Per tooth, ceramic");
  });

  it("loads the example folder", () => {
    const kb = loadKnowledge("business/knowledge")!;
    expect(kb.sources.sort()).toEqual(["faq.md", "price-list.csv"]);
    expect(loadKnowledge("does-not-exist")).toBeUndefined();
  });
});

describe("knowledge search", () => {
  const kb = loadKnowledge("business/knowledge")!;
  it.each([
    ["How much is whitening?", "Teeth whitening"],
    ["what are your x-ray prices", "X-ray"],
    ["can I cancel my appointment", "Cancelling"],
    ["do you see children? my son is four", "Children"],
    ["sensitive teeth after cleanings", "After a cleaning"],
  ])("%s → %s", (query, expected) => {
    const top = KnowledgeBase.format(kb.search(query, 2));
    expect(top).toContain(expected);
  });

  it("doesn't know synonyms (the model's search_knowledge query covers that)", () => {
    expect(KnowledgeBase.format(kb.search("do you treat kids", 2))).not.toContain("Children");
  });

  it("finds nothing for unrelated questions", () => {
    expect(kb.search("what's the weather on Mars")).toEqual([]);
  });

  it("is offered as a tool the model can query in English", async () => {
    const gate = new ToolGate(new ToolSet(undefined, [searchKnowledgeTool(kb)]));
    const outcome = await gate.handle(
      { type: "tool_call", id: "k1", name: "search_knowledge", input: { query: "implant price" } },
      { turnId: 1, callerText: "इम्प्लांट कितने का है?", language: "hi", defaultLanguage: "en" },
    );
    expect(outcome.status).toBe("ok");
    expect(outcome.content).toContain("25,000");
  });
});

describe("knowledge in the prompt", () => {
  const config = parseBusinessConfig({ version: 1, business: { name: "X", description: "A small test business that answers phone calls from customers." }, agent: { greeting: "Hi" } });
  it("includes a small folder whole", () => {
    const prompt = buildVoiceSystemPrompt(config, new Date(), { knowledge: "[faq.md]\nParking in front." });
    expect(prompt).toContain("# Knowledge");
    expect(prompt).toContain("Parking in front.");
  });

  it("adds matching parts to each turn when the folder is large", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kb-"));
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "policies.md"), "# Policies\n\n## Pets\nService dogs are welcome.\n\n## Wifi\nGuest wifi password is on the desk.");
    const base = loadKnowledge(dir)!;
    const seen: LLMStreamOptions[] = [];
    const llm: LLMProvider = {
      id: "spy",
      async *stream(o: LLMStreamOptions): AsyncIterable<string | ToolCall> {
        seen.push(o);
        yield "Yes, service dogs are welcome.";
      },
    };
    const transport = new RecordingTransport();
    const session = new VoiceSession({
      config: parseBusinessConfig({ version: 1, business: { name: "X", description: "A small test business that answers phone calls from customers." }, agent: { greeting: "Hi" }, voice: { thinking_filler_ms: 0 } }),
      providers: { stt: new FakeSTT(), llm, tts: new FakeTTS() },
      transport,
      logger: silentLogger,
      knowledge: { base, inline: false },
      tools: new ToolGate(new ToolSet(undefined, [searchKnowledgeTool(base)])),
    });
    await session.start();
    await waitFor(() => transport.of("agent_done").length === 1);
    session.handleMessage({ type: "text", text: "Can I bring my dog?" });
    await waitFor(() => transport.of("agent_done").length === 2);
    const notes = seen[0]!.messages.filter((m) => m.role === "system").map((m) => m.content);
    expect(notes.some((n) => n.includes("Service dogs are welcome") && n.includes("policies.md"))).toBe(true);
    expect(notes.some((n) => n.includes("Wifi"))).toBe(false);
    expect(seen[0]!.tools!.map((t) => t.name)).toEqual(["search_knowledge"]);
    expect(session.transcript.some((m) => m.content.includes("Knowledge that may help"))).toBe(false); // not stored
  });
});
