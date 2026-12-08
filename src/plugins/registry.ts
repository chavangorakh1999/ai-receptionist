import type { LLMProvider, Providers, STTProvider, TTSProvider } from "../sdk/types.js";
import { OpenAICompatibleLLM } from "./llm-openai-compatible.js";
import { MockLLM, MockSTT, MockTTS } from "./mock.js";
import { DeepgramSTT } from "./stt-deepgram.js";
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
    stt: mock ? "mock" : (env.STT_PROVIDER ?? "deepgram"),
    llm: mock ? "mock" : (env.LLM_PROVIDER ?? "openai-compatible"),
    tts: mock ? "mock" : (env.TTS_PROVIDER ?? "elevenlabs"),
  };
}

export function createProviders(env: Env = process.env): Providers {
  const chosen = choices(env);
  return { stt: createSTT(chosen.stt, env), llm: createLLM(chosen.llm, env), tts: createTTS(chosen.tts, env) };
}

function createSTT(kind: string, env: Env): STTProvider {
  switch (kind) {
    case "mock":
      return new MockSTT();
    case "deepgram":
      return new DeepgramSTT({
        apiKey: required(env, "DEEPGRAM_API_KEY", "speech-to-text"),
        model: env.DEEPGRAM_MODEL || undefined,
        endpointingMs: env.STT_ENDPOINTING_MS ? Number(env.STT_ENDPOINTING_MS) : undefined,
      });
    default:
      throw new ConfigError(`Unknown STT_PROVIDER "${kind}". Use deepgram or mock.`);
  }
}

function createLLM(kind: string, env: Env): LLMProvider {
  switch (kind) {
    case "mock":
      return new MockLLM();
    case "openai-compatible":
      return new OpenAICompatibleLLM({
        apiKey: required(env, "LLM_API_KEY", "language model"),
        model: required(env, "LLM_MODEL", "a fast chat model id from your provider"),
        baseUrl: env.LLM_BASE_URL || undefined,
      });
    default:
      throw new ConfigError(`Unknown LLM_PROVIDER "${kind}". Use openai-compatible or mock.`);
  }
}

function createTTS(kind: string, env: Env): TTSProvider {
  switch (kind) {
    case "mock":
      return new MockTTS();
    case "elevenlabs":
      return new ElevenLabsTTS({
        apiKey: required(env, "ELEVENLABS_API_KEY", "text-to-speech"),
        voiceId: required(env, "ELEVENLABS_VOICE_ID", "run `npm run voices` to list your voices"),
        modelId: env.ELEVENLABS_MODEL_ID || undefined,
      });
    case "openai":
      return new OpenAITTS({
        apiKey: env.OPENAI_TTS_API_KEY || required(env, "LLM_API_KEY", "used for OpenAI TTS when OPENAI_TTS_API_KEY is unset"),
        model: required(env, "OPENAI_TTS_MODEL", "an OpenAI text-to-speech model id"),
        voice: required(env, "OPENAI_TTS_VOICE", "an OpenAI voice name"),
      });
    default:
      throw new ConfigError(`Unknown TTS_PROVIDER "${kind}". Use elevenlabs, openai or mock.`);
  }
}
