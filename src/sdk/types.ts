/**
 * Plug-in contracts. These become the public `@receptionist/sdk` package later,
 * so keep them small, provider-neutral and stable.
 */

/** Raw 16-bit little-endian mono PCM. */
export type PcmChunk = Buffer;

// ---------------------------------------------------------------- STT

export type STTEvent =
  /** Partial words for the current utterance; may change. */
  | { type: "interim"; text: string }
  /** A stable piece of the current utterance. */
  | { type: "final"; text: string; /** Language the recogniser heard, e.g. "hi-IN", if it reports one. */ language?: string }
  /** Voice activity started (no words yet). */
  | { type: "speech_started" }
  /** The provider believes the caller finished their turn. */
  | { type: "end_of_turn" }
  | { type: "error"; error: Error };

export interface STTStream {
  /** Push 16 kHz PCM16 mono audio. */
  write(chunk: PcmChunk): void;
  close(): Promise<void>;
}

export interface STTOpenOptions {
  /** BCP-47-ish code, or "multi" for automatic multilingual detection. */
  language: string;
  /** All languages the business supports, e.g. ["en", "hi"]. */
  languages: string[];
  sampleRate: number;
  onEvent: (event: STTEvent) => void;
}

export interface STTProvider {
  readonly id: string;
  open(options: STTOpenOptions): Promise<STTStream>;
}

// ---------------------------------------------------------------- LLM

/** A tool call the model asked for. `input` is the parsed JSON arguments. */
export interface ToolCall {
  type: "tool_call";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** assistant: tools the model called in this message. */
  toolCalls?: ToolCall[];
  /** tool: which call this is the result of. */
  toolCallId?: string;
  /** tool: the tool's name. */
  name?: string;
  /** tool: the call failed or was refused. */
  isError?: boolean;
}

/** A tool offered to the model. */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  inputSchema: Record<string, unknown>;
}

export interface LLMStreamOptions {
  messages: ChatMessage[];
  signal: AbortSignal;
  maxTokens?: number;
  temperature?: number;
  /** Tools the model may call. Providers without tool support ignore them. */
  tools?: ToolSpec[];
}

export interface LLMProvider {
  readonly id: string;
  /**
   * Yields text deltas as strings and, at the point the model finishes one, complete tool calls.
   * Must stop promptly when `signal` aborts.
   */
  stream(options: LLMStreamOptions): AsyncIterable<string | ToolCall>;
}

// ---------------------------------------------------------------- TTS

export interface TTSOptions {
  signal: AbortSignal;
  /** Text already spoken in this turn, for prosody continuity where supported. */
  previousText?: string;
  language?: string;
  /**
   * A scratch object shared by every sentence of one reply. Providers may keep state in it
   * (e.g. request IDs) so the sentences sound like one continuous utterance.
   */
  turnContext?: Record<string, unknown>;
}

export interface TTSProvider {
  readonly id: string;
  /** Sample rate of the PCM16 mono audio this provider yields. */
  readonly sampleRate: number;
  /** Yields PCM16 mono chunks (even byte length). Must stop when `signal` aborts. */
  synthesize(text: string, options: TTSOptions): AsyncIterable<PcmChunk>;
}

export interface Providers {
  stt: STTProvider;
  llm: LLMProvider;
  tts: TTSProvider;
}
