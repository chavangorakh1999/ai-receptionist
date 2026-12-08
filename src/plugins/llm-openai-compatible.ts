import type { ChatMessage, LLMProvider, LLMStreamOptions, ToolCall } from "../sdk/types.js";
import { parseArgs } from "./llm-bedrock.js";

/** Our history in Chat Completions format: tool calls on assistant messages, results as role "tool". */
export function toOpenAIMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((m) => {
    if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content || "(no result)" };
    if (m.role === "assistant" && m.toolCalls?.length) {
      return {
        role: "assistant",
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.input) },
        })),
      };
    }
    return { role: m.role, content: m.content };
  });
}

export interface OpenAICompatibleOptions {
  apiKey: string;
  model: string;
  /** Any OpenAI-compatible Chat Completions endpoint: OpenAI, Groq, OpenRouter, Together, Ollama... */
  baseUrl?: string;
}

/** Streams Chat Completions over SSE using plain fetch, so any compatible provider works. */
export class OpenAICompatibleLLM implements LLMProvider {
  readonly id: string;
  private readonly baseUrl: string;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    this.id = `llm:${new URL(this.baseUrl).host}/${options.model}`;
  }

  async *stream({ messages, signal, maxTokens, temperature, tools }: LLMStreamOptions): AsyncIterable<string | ToolCall> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      signal,
      headers: { Authorization: `Bearer ${this.options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.options.model,
        messages: toOpenAIMessages(messages),
        tools: tools?.length
          ? tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }))
          : undefined,
        stream: true,
        max_tokens: maxTokens,
        temperature,
      }),
    });
    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => "");
      throw new Error(`LLM request failed: HTTP ${res.status} ${detail.slice(0, 300)}`);
    }

    const decoder = new TextDecoder();
    let buffer = "";
    const calls = new Map<number, { id: string; name: string; args: string }>();
    const finishCalls = function* (): Generator<ToolCall> {
      for (const c of [...calls.values()]) yield { type: "tool_call", id: c.id, name: c.name, input: parseArgs(c.args) };
      calls.clear();
    };
    for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(bytes, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") {
          yield* finishCalls();
          return;
        }
        let json: StreamChunk;
        try {
          json = JSON.parse(data) as StreamChunk;
        } catch {
          continue; // ignore keep-alive comments and partial lines
        }
        const choice = json.choices?.[0];
        const delta = choice?.delta;
        if (delta?.content) yield delta.content;
        for (const tc of delta?.tool_calls ?? []) {
          const call = calls.get(tc.index ?? 0) ?? { id: "", name: "", args: "" };
          if (tc.id) call.id = tc.id;
          if (tc.function?.name) call.name += tc.function.name;
          if (tc.function?.arguments) call.args += tc.function.arguments;
          calls.set(tc.index ?? 0, call);
        }
        if (choice?.finish_reason) yield* finishCalls();
      }
    }
    yield* finishCalls(); // stream ended without [DONE]
  }
}

interface StreamChunk {
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string;
      tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
    };
  }>;
}
