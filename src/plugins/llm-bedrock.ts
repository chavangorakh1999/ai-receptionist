import {
  BedrockRuntimeClient,
  ConverseStreamCommand,
  type ConverseStreamCommandOutput,
  type Message,
  type SystemContentBlock,
} from "@aws-sdk/client-bedrock-runtime";
import type { ChatMessage, LLMProvider, LLMStreamOptions } from "../sdk/types.js";

type SendOnly = { send(command: ConverseStreamCommand, options?: { abortSignal?: AbortSignal }): Promise<ConverseStreamCommandOutput> };

export interface BedrockOptions {
  region: string;
  /** A model ID or inference profile ID enabled in your account, e.g. an Amazon Nova or Claude model. */
  modelId: string;
  /** For tests. */
  client?: SendOnly;
}

/**
 * Converse requires the conversation to start with a user turn and roles to alternate.
 * Our history starts with the spoken greeting and can contain merged or failed turns, so normalise it.
 */
export function toBedrockConversation(messages: ChatMessage[]): { system: SystemContentBlock[]; messages: Message[] } {
  const system = messages.filter((m) => m.role === "system" && m.content.trim()).map((m) => ({ text: m.content }));
  const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
  for (const m of messages) {
    if (m.role === "system" || !m.content.trim()) continue;
    const last = turns.at(-1);
    if (last && last.role === m.role) last.text = `${last.text}\n${m.content}`;
    else turns.push({ role: m.role, text: m.content });
  }
  if (turns[0]?.role === "assistant") turns.unshift({ role: "user", text: "(The caller has connected.)" });
  return { system, messages: turns.map((t) => ({ role: t.role, content: [{ text: t.text }] })) };
}

/** Amazon Bedrock via the Converse streaming API, so any Converse-capable model works. */
export class BedrockLLM implements LLMProvider {
  readonly id: string;
  private readonly client: SendOnly;

  constructor(private readonly options: BedrockOptions) {
    this.id = `bedrock/${options.modelId}`;
    this.client = options.client ?? new BedrockRuntimeClient({ region: options.region });
  }

  async *stream({ messages, signal, maxTokens, temperature }: LLMStreamOptions): AsyncIterable<string> {
    const conversation = toBedrockConversation(messages);
    const response = await this.client.send(
      new ConverseStreamCommand({
        modelId: this.options.modelId,
        system: conversation.system,
        messages: conversation.messages,
        inferenceConfig: { maxTokens, temperature },
      }),
      { abortSignal: signal },
    );
    for await (const event of response.stream ?? []) {
      if (signal.aborted) return;
      const text = event.contentBlockDelta?.delta?.text;
      if (text) yield text;
    }
  }
}
