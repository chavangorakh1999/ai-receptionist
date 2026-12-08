import type { LLMProvider, LLMStreamOptions } from "../sdk/types.js";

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

  async *stream({ messages, signal, maxTokens, temperature }: LLMStreamOptions): AsyncIterable<string> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      signal,
      headers: { Authorization: `Bearer ${this.options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.options.model,
        messages,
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
    for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(bytes, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return;
        try {
          const json = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string } }> };
          const delta = json.choices?.[0]?.delta?.content;
          if (delta) yield delta;
        } catch {
          // ignore keep-alive comments and partial lines
        }
      }
    }
  }
}
