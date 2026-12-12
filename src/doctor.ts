import "dotenv/config";
import { resolve } from "node:path";
import { loadBusinessConfig, sttLanguage } from "./config/business.js";
import { businessPaths } from "./config/paths.js";
import { loadKnowledge } from "./knowledge/index.js";
import { loadMcpConfig } from "./mcp/config.js";
import { McpHost } from "./mcp/host.js";
import { awsRegion, choices, createProviders } from "./plugins/registry.js";
import { AwsTranscribeSTT } from "./plugins/stt-aws-transcribe.js";
import { ConversationStore } from "./store/index.js";
import { enabledChannels } from "./messaging/http.js";

/** Checks config and keys, then makes one cheap request to each provider. */
const ok = (msg: string) => console.log(`  ✔ ${msg}`);
const bad = (msg: string) => console.log(`  ✖ ${msg}`);
let failures = 0;

async function check(name: string, fn: () => Promise<string>): Promise<void> {
  try {
    // A check that hangs (e.g. a network that blocks HTTP/2) should fail, not freeze the doctor.
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("no answer within 20 s (a firewall or proxy may be blocking it)")), 20000);
    });
    try {
      ok(`${name}: ${await Promise.race([fn(), timedOut])}`);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    failures++;
    bad(`${name}: ${(err as Error).message}`);
  }
}

console.log("\nReceptionist doctor\n");
const env = process.env;
const chosen = choices(env);
const paths = businessPaths(process.cwd(), env);

await check("business.yaml", async () => {
  const config = loadBusinessConfig(paths.config);
  return `${config.business.name} from ${paths.dir}, languages ${config.agent.languages.join("/")}, STT language "${sttLanguage(config)}"`;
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

const usesAws = [chosen.stt === "aws-transcribe", chosen.llm === "bedrock", chosen.tts === "aws-polly"].some(Boolean);
if (usesAws) {
  const region = awsRegion(env);
  const { STSClient, GetCallerIdentityCommand } = await import("@aws-sdk/client-sts");
  let credentialsOk = false;
  await check("AWS credentials", async () => {
    const id = await new STSClient({ region }).send(new GetCallerIdentityCommand({}));
    credentialsOk = true;
    return `account ${id.Account}, ${id.Arn?.split(":").pop()}, region ${region}`;
  });

  const failuresBeforeBedrock = failures;
  if (credentialsOk && chosen.llm === "bedrock" && env.BEDROCK_MODEL_ID) {
    await check("Bedrock model", async () => {
      const { BedrockRuntimeClient, ConverseCommand } = await import("@aws-sdk/client-bedrock-runtime");
      const started = performance.now();
      await new BedrockRuntimeClient({ region: env.BEDROCK_REGION || region }).send(
        new ConverseCommand({
          modelId: env.BEDROCK_MODEL_ID,
          messages: [{ role: "user", content: [{ text: "Say OK." }] }],
          inferenceConfig: { maxTokens: 5 },
        }),
      );
      return `${env.BEDROCK_MODEL_ID} answered in ${Math.round(performance.now() - started)} ms (non-streaming)`;
    });
  }

  if (credentialsOk && chosen.llm === "bedrock" && (!env.BEDROCK_MODEL_ID || failures > failuresBeforeBedrock)) {
    await check("Bedrock models you can use", async () => {
      const lines = await suggestBedrockModels(env.BEDROCK_REGION || region);
      console.log(lines.map((l) => `      ${l}`).join("\n"));
      throw new Error(
        `${env.BEDROCK_MODEL_ID ? "replace" : "set"} BEDROCK_MODEL_ID in .env with one of the IDs above (smaller models answer faster)`,
      );
    });
  }

  if (credentialsOk && chosen.tts === "aws-polly") {
    await check("Polly voice", async () => {
      const { PollyClient, DescribeVoicesCommand } = await import("@aws-sdk/client-polly");
      const voiceId = env.POLLY_VOICE_ID || "Kajal";
      const engine = env.POLLY_ENGINE || "neural";
      const { Voices = [] } = await new PollyClient({ region }).send(
        new DescribeVoicesCommand({ Engine: engine as "neural" }),
      );
      const voice = Voices.find((v) => v.Id === voiceId);
      if (!voice) throw new Error(`voice ${voiceId} is not available with the ${engine} engine in ${region}`);
      return `${voiceId} (${engine}, ${[voice.LanguageCode, ...(voice.AdditionalLanguageCodes ?? [])].join(", ")})`;
    });
  }

  if (credentialsOk && chosen.stt === "aws-transcribe") {
    await check("Transcribe streaming", async () => {
      // Built directly so a problem with another provider (e.g. no Bedrock model yet) doesn't hide this check.
      const stt = new AwsTranscribeSTT({ region });
      let failure: Error | undefined;
      const stream = await stt.open({
        language: "multi",
        languages: (env.TRANSCRIBE_LANGUAGES || "en,hi").split(","),
        sampleRate: 16000,
        onEvent: (e) => {
          if (e.type === "error") failure = e.error;
        },
      });
      // 3 s of silence, sent in real time like a caller's mic.
      for (let i = 0; i < 150 && !failure; i++) {
        stream.write(Buffer.alloc(640));
        await new Promise((r) => setTimeout(r, 20));
      }
      await stream.close();
      if (failure) throw failure;
      return "stream opened and accepted 3 s of audio";
    });
  }
}

/** Text models in the region that can stream, as inference profile IDs where the model needs one. */
async function suggestBedrockModels(region: string): Promise<string[]> {
  const { BedrockClient, ListFoundationModelsCommand, ListInferenceProfilesCommand } = await import(
    "@aws-sdk/client-bedrock"
  );
  const client = new BedrockClient({ region });
  const { modelSummaries = [] } = await client.send(new ListFoundationModelsCommand({ byOutputModality: "TEXT" }));
  const chat = modelSummaries.filter(
    (m) =>
      m.responseStreamingSupported &&
      m.modelLifecycle?.status === "ACTIVE" &&
      (m.inputModalities ?? []).includes("TEXT") &&
      !/embed|rerank|guard/i.test(m.modelId ?? ""),
  );
  const profiles: { inferenceProfileId?: string; models?: { modelArn?: string }[] }[] = [];
  let nextToken: string | undefined;
  do {
    const page = await client.send(new ListInferenceProfilesCommand({ nextToken, maxResults: 100 }));
    profiles.push(...(page.inferenceProfileSummaries ?? []));
    nextToken = page.nextToken;
  } while (nextToken);

  const ids: string[] = [];
  for (const m of chat) {
    if (m.inferenceTypesSupported?.includes("ON_DEMAND")) ids.push(`${m.modelId}   (${m.providerName})`);
    else {
      const profile = profiles.find((p) => p.models?.some((pm) => pm.modelArn?.endsWith(`/${m.modelId}`)));
      if (profile?.inferenceProfileId) ids.push(`${profile.inferenceProfileId}   (${m.providerName})`);
    }
  }
  if (!ids.length) throw new Error(`no streaming text models found in ${region}; try BEDROCK_REGION=us-east-1`);
  return ids.sort();
}

await check("knowledge", async () => {
  const dir = paths.knowledge;
  const kb = loadKnowledge(dir);
  if (!kb) return `no documents in ${dir} (only the facts in business.yaml are used)`;
  const inline = kb.size <= Number(env.KNOWLEDGE_INLINE_CHARS ?? 12000);
  return `${kb.sources.length} file(s) (${kb.sources.join(", ")}), ${kb.chunks.length} parts, ${kb.size} characters: ${inline ? "included in the prompt whole" : "searched per turn and with search_knowledge"}`;
});

const mcpPath = paths.mcp;
await check("MCP tools", async () => {
  const mcp = loadMcpConfig(mcpPath);
  if (!mcp) return "no mcp.yaml, so the agent has no tools (it takes messages instead)";
  const quiet = { info() {}, warn() {}, error() {} };
  const host = new McpHost(mcp, quiet);
  try {
    await host.connect();
    const lines = host.servers.map((s) =>
      s.connected
        ? `${s.name}: connected, exposes ${s.tools.join(", ") || "nothing"}${s.hidden.length ? ` (hidden: ${s.hidden.join(", ")})` : ""}`
        : `${s.name}: NOT connected (${s.error ?? "unknown error"})`,
    );
    console.log(lines.map((l) => `      ${l}`).join("\n"));
    const down = host.servers.filter((s) => !s.connected).length;
    if (down) throw new Error(`${down} MCP server(s) could not be reached`);
    return `${host.tools.length} tool(s) ready: ${host.tools.map((t) => `${t.name} (${t.rule.policy})`).join(", ")}`;
  } finally {
    await host.close();
  }
});

await check("message channels", async () => {
  const groups: Record<string, string[]> = {
    "WhatsApp Cloud API": ["WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_ACCESS_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN"],
    Twilio: ["TWILIO_AUTH_TOKEN", "PUBLIC_URL"],
  };
  for (const [name, keys] of Object.entries(groups)) {
    const missing = keys.filter((k) => !env[k]);
    if (missing.length && missing.length < keys.length) throw new Error(`${name} is half set up: missing ${missing.join(", ")}`);
  }
  const on = enabledChannels(env);
  const phone = loadBusinessConfig(paths.config).phone;
  if (env.TWILIO_AUTH_TOKEN && !env.TWILIO_ACCOUNT_SID && (phone.transfer_to || phone.missed_call?.via === "sms")) {
    throw new Error("phone.transfer_to and SMS missed-call follow-ups need TWILIO_ACCOUNT_SID");
  }
  if (env.INBOX_PASSWORD && env.INBOX_PASSWORD.length < 12) {
    throw new Error("INBOX_PASSWORD is too short: use at least 12 characters, it guards every customer conversation");
  }
  if (env.INBOX_PASSWORD && env.STORE === "none") throw new Error("The staff inbox needs saved conversations: remove STORE=none");
  if (env.WEBRTC_PORT_RANGE && !/^\d+\s*-\s*\d+$/.test(env.WEBRTC_PORT_RANGE.trim())) {
    throw new Error(`WEBRTC_PORT_RANGE should look like 40000-40100, not "${env.WEBRTC_PORT_RANGE}"`);
  }
  if (env.INBOX_PASSWORD) on.push("staff inbox (/inbox)");
  return on.length ? on.join(", ") : "none (optional; see docs/integrations.md)";
});

await check("guardrails and privacy", async () => {
  const config = loadBusinessConfig(paths.config);
  const g = config.guardrails;
  const parts: string[] = [];
  if (g.self_harm.enabled) parts.push("self-harm");
  if (g.emergency.length) parts.push(`${g.emergency.length} emergency rule(s)`);
  if (g.abuse.enabled) parts.push(`abuse (ends at ${g.abuse.max_strikes})`);
  if (g.never_say.length) parts.push(`${g.never_say.length} never-say rule(s)`);
  if (g.check_prices) parts.push("price check");
  if (env.BEDROCK_GUARDRAIL_ID) {
    if (chosen.llm !== "bedrock") throw new Error("BEDROCK_GUARDRAIL_ID only works with LLM_PROVIDER=bedrock");
    const version = env.BEDROCK_GUARDRAIL_VERSION || "DRAFT";
    if (!/^(DRAFT|\d+)$/.test(version)) throw new Error(`BEDROCK_GUARDRAIL_VERSION should be DRAFT or a number, not "${version}"`);
    parts.push(`Bedrock Guardrail ${env.BEDROCK_GUARDRAIL_ID} (version ${version})`);
  }
  if (env.RETENTION_DAYS !== undefined && env.RETENTION_DAYS !== "") {
    const days = Number(env.RETENTION_DAYS);
    if (!Number.isInteger(days) || days < 0) throw new Error(`RETENTION_DAYS should be a whole number of days (0 keeps everything), not "${env.RETENTION_DAYS}"`);
    parts.push(days ? `conversations deleted after ${days} days` : "conversations kept until deleted");
  }
  return parts.length ? parts.join(", ") : "off";
});

await check("saved calls", async () => {
  if (env.STORE === "none") return "STORE=none, so calls are not saved";
  // Opening the store also creates the tables if they are missing.
  const store = await ConversationStore.open({ databaseUrl: env.DATABASE_URL, dataDir: env.DATA_DIR ?? resolve("data/pglite") });
  try {
    const recent = await store.list(1000);
    return `${store.kind === "postgres" ? "Postgres server (DATABASE_URL)" : "embedded Postgres in data/"}, ${recent.length} call(s) saved`;
  } finally {
    await store.close();
  }
});

console.log(failures ? `\n${failures} problem(s) found.\n` : "\nAll good. Run `npm run dev` and open the page.\n");
process.exit(failures ? 1 : 0);
