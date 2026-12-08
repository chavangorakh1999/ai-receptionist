import "dotenv/config";
import { resolve } from "node:path";
import { loadBusinessConfig, sttLanguage } from "./config/business.js";
import { awsRegion, choices, createProviders } from "./plugins/registry.js";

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
      const { stt } = createProviders(env);
      let failure: Error | undefined;
      const stream = await stt.open({
        language: "multi",
        languages: (env.TRANSCRIBE_LANGUAGES || "en,hi").split(","),
        sampleRate: 16000,
        onEvent: (e) => {
          if (e.type === "error") failure = e.error;
        },
      });
      for (let i = 0; i < 50; i++) stream.write(Buffer.alloc(640)); // 1 s of silence
      await new Promise((r) => setTimeout(r, 1500));
      await stream.close();
      if (failure) throw failure;
      return "stream opened and accepted audio";
    });
  }
}

console.log(failures ? `\n${failures} problem(s) found.\n` : "\nAll good. Run `npm run dev` and open the page.\n");
process.exit(failures ? 1 : 0);
