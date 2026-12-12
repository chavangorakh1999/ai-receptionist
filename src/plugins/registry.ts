import { withoutThinking } from "../agent/thinking.js";
import type { LLMProvider, Providers, STTProvider, TTSProvider } from "../sdk/types.js";
import { BedrockLLM } from "./llm-bedrock.js";
import { OpenAICompatibleLLM } from "./llm-openai-compatible.js";
import { MockLLM, MockSTT, MockTTS } from "./mock.js";
import { AwsTranscribeSTT } from "./stt-aws-transcribe.js";
import { DeepgramSTT } from "./stt-deepgram.js";
import { AwsPollyTTS } from "./tts-aws-polly.js";
import { ElevenLabsTTS } from "./tts-elevenlabs.js";
import { OpenAITTS } from "./tts-openai.js";

type Env = Record<string, string | undefined>;

export class ConfigError extends Error {}

function required(env: Env, name: string, hint: string): string {
  const value = env[name]?.trim();
  if (!value) throw new ConfigError(`Missing ${name} in .env (${hint}).`);
  return value;
}

export function choices(env: Env): { stt: string; llm: string; tts: string } {
  const mock = env.MOCK_PROVIDERS === "1" || env.MOCK_PROVIDERS === "true";
  return {
    stt: mock ? "mock" : (env.STT_PROVIDER || "aws-transcribe"),
    llm: mock ? "mock" : (env.LLM_PROVIDER || "bedrock"),
    tts: mock ? "mock" : (env.TTS_PROVIDER || "aws-polly"),
  };
}

export function awsRegion(env: Env): string {
  return env.AWS_REGION || env.AWS_DEFAULT_REGION || "ap-south-1";
}

const num = (v: string | undefined) => (v ? Number(v) : undefined);

export interface ProviderHooks {
  /** A Bedrock Guardrail replaced a reply with its blocked message. */
  onGuardrail?: () => void;
}

export function createProviders(env: Env = process.env, hooks: ProviderHooks = {}): Providers {
  const chosen = choices(env);
  return { stt: createSTT(chosen.stt, env), llm: withoutThinking(createLLM(chosen.llm, env, hooks)), tts: createTTS(chosen.tts, env) };
}

function createSTT(kind: string, env: Env): STTProvider {
  switch (kind) {
    case "mock":
      return new MockSTT();
    case "aws-transcribe":
      return new AwsTranscribeSTT({
        region: awsRegion(env),
        locales: env.TRANSCRIBE_LANGUAGES?.split(",").map((l) => l.trim()).filter(Boolean),
        endpointingMs: num(env.STT_ENDPOINTING_MS),
        vadThreshold: num(env.STT_VAD_THRESHOLD),
      });
    case "deepgram":
      return new DeepgramSTT({
        apiKey: required(env, "DEEPGRAM_API_KEY", "speech-to-text"),
        model: env.DEEPGRAM_MODEL || undefined,
        endpointingMs: env.STT_ENDPOINTING_MS ? Number(env.STT_ENDPOINTING_MS) : undefined,
      });
    default:
      throw new ConfigError(`Unknown STT_PROVIDER "${kind}". Use aws-transcribe, deepgram or mock.`);
  }
}

function createLLM(kind: string, env: Env, hooks: ProviderHooks = {}): LLMProvider {
  switch (kind) {
    case "mock":
      return new MockLLM();
    case "bedrock":
      return new BedrockLLM({
        region: env.BEDROCK_REGION || awsRegion(env),
        modelId: required(env, "BEDROCK_MODEL_ID", "a Bedrock model or inference profile ID enabled in your account"),
        guardrail: env.BEDROCK_GUARDRAIL_ID
          ? { id: env.BEDROCK_GUARDRAIL_ID, version: env.BEDROCK_GUARDRAIL_VERSION || "DRAFT" }
          : undefined,
        onGuardrail: hooks.onGuardrail,
      });
    case "openai-compatible":
      return new OpenAICompatibleLLM({
        apiKey: required(env, "LLM_API_KEY", "language model"),
        model: required(env, "LLM_MODEL", "a fast chat model id from your provider"),
        baseUrl: env.LLM_BASE_URL || undefined,
      });
    default:
      throw new ConfigError(`Unknown LLM_PROVIDER "${kind}". Use bedrock, openai-compatible or mock.`);
  }
}

function createTTS(kind: string, env: Env): TTSProvider {
  switch (kind) {
    case "mock":
      return new MockTTS();
    case "aws-polly":
      return new AwsPollyTTS({ region: awsRegion(env), voiceId: env.POLLY_VOICE_ID, engine: env.POLLY_ENGINE, rate: env.POLLY_RATE });
    case "elevenlabs":
      return new ElevenLabsTTS({
        apiKey: required(env, "ELEVENLABS_API_KEY", "text-to-speech"),
        voiceId: required(env, "ELEVENLABS_VOICE_ID", "run `npm run voices` to list your voices"),
        modelId: env.ELEVENLABS_MODEL_ID || undefined,
        stability: num(env.ELEVENLABS_STABILITY),
        similarityBoost: num(env.ELEVENLABS_SIMILARITY),
        style: num(env.ELEVENLABS_STYLE),
        speed: num(env.ELEVENLABS_SPEED),
      });
    case "openai":
      return new OpenAITTS({
        apiKey: env.OPENAI_TTS_API_KEY || required(env, "LLM_API_KEY", "used for OpenAI TTS when OPENAI_TTS_API_KEY is unset"),
        model: required(env, "OPENAI_TTS_MODEL", "an OpenAI text-to-speech model id"),
        voice: required(env, "OPENAI_TTS_VOICE", "an OpenAI voice name"),
      });
    default:
      throw new ConfigError(`Unknown TTS_PROVIDER "${kind}". Use aws-polly, elevenlabs, openai or mock.`);
  }
}
