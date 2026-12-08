import "dotenv/config";
import { resolve } from "node:path";
import { loadBusinessConfig, sttLanguage } from "./config/business.js";
import { choices, createProviders } from "./plugins/registry.js";

/** Checks config and keys, then makes one cheap request to each provider. */
const ok = (msg: string) => console.log(`  ✔ ${msg}`);
const bad = (msg: string) => console.log(`  ✖ ${msg}`);
let failures = 0;

async function check(name: string, fn: () => Promise<string>): Promise<void> {
  try {
    ok(`${name}: ${await fn()}`);
  } catch (err) {
    failures++;
    bad(`${name}: ${(err as Error).message}`);
  }
}

console.log("\nReceptionist doctor\n");
const env = process.env;
const chosen = choices(env);

await check("business.yaml", async () => {
  const config = loadBusinessConfig(resolve(env.BUSINESS_CONFIG ?? "business.yaml"));
  return `${config.business.name}, languages ${config.agent.languages.join("/")}, STT language "${sttLanguage(config)}"`;
});

await check("providers", async () => {
  createProviders(env);
  return `stt=${chosen.stt}, llm=${chosen.llm}, tts=${chosen.tts}`;
});

async function get(url: string, headers: Record<string, string>): Promise<Response> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

if (chosen.stt === "deepgram" && env.DEEPGRAM_API_KEY) {
  await check("Deepgram key", async () => {
    await get("https://api.deepgram.com/v1/projects", { Authorization: `Token ${env.DEEPGRAM_API_KEY}` });
    return "accepted";
  });
}

if (chosen.llm === "openai-compatible" && env.LLM_API_KEY && env.LLM_MODEL) {
  await check("LLM", async () => {
    const base = (env.LLM_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
    const started = performance.now();
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Bearer ${env.LLM_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: env.LLM_MODEL, messages: [{ role: "user", content: "Say OK." }], max_tokens: 5 }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return `${env.LLM_MODEL} answered in ${Math.round(performance.now() - started)} ms (non-streaming)`;
  });
}

if (chosen.tts === "elevenlabs" && env.ELEVENLABS_API_KEY) {
  await check("ElevenLabs voice", async () => {
    const res = await get(`https://api.elevenlabs.io/v1/voices/${env.ELEVENLABS_VOICE_ID ?? ""}`, {
      "xi-api-key": env.ELEVENLABS_API_KEY!,
    });
    const voice = (await res.json()) as { name?: string };
    return `voice "${voice.name ?? env.ELEVENLABS_VOICE_ID}" found`;
  });
}

console.log(failures ? `\n${failures} problem(s) found.\n` : "\nAll good. Run `npm run dev` and open the page.\n");
process.exit(failures ? 1 : 0);
