import {
  BedrockRuntimeClient,
  ConverseStreamCommand,
  type ContentBlock,
  type ConverseStreamCommandOutput,
  type Message,
  type SystemContentBlock,
  type ToolUseBlock,
} from "@aws-sdk/client-bedrock-runtime";
import type { ChatMessage, LLMProvider, LLMStreamOptions, ToolCall } from "../sdk/types.js";

/** Bedrock's JSON document type, without depending on @smithy/types directly. */
type DocumentType = NonNullable<ToolUseBlock["input"]>;

type SendOnly = { send(command: ConverseStreamCommand, options?: { abortSignal?: AbortSignal }): Promise<ConverseStreamCommandOutput> };

export interface BedrockOptions {
  region: string;
  /** A model ID or inference profile ID enabled in your account, e.g. an Amazon Nova or Claude model. */
  modelId: string;
  /**
   * An Amazon Bedrock Guardrail (content filters, denied topics, word filters) applied to every reply.
   * Bedrock replaces a blocked reply with the guardrail's own "blocked" message.
   */
  guardrail?: { id: string; version: string };
  /** Told when a guardrail stopped a reply. */
  onGuardrail?: () => void;
  /** For tests. */
  client?: SendOnly;
}

/**
 * Converse requires the conversation to start with a user turn and roles to alternate.
 * Our history starts with the spoken greeting and can contain merged or failed turns, so normalise it.
 * Tool calls become toolUse blocks on the assistant turn; tool results become toolResult blocks on the
 * following user turn (Converse's format).
 */
export function toBedrockConversation(messages: ChatMessage[]): { system: SystemContentBlock[]; messages: Message[] } {
  const system = messages.filter((m) => m.role === "system" && m.content.trim()).map((m) => ({ text: m.content }));
  const turns: Array<{ role: "user" | "assistant"; content: ContentBlock[] }> = [];
  const add = (role: "user" | "assistant", blocks: ContentBlock[]) => {
    if (!blocks.length) return;
    const last = turns.at(-1);
    if (last && last.role === role) {
      // Merge text into the previous text block so repeated turns read as one.
      const prev = last.content.at(-1);
      const next = blocks[0]!;
      if (prev && "text" in prev && prev.text !== undefined && "text" in next && next.text !== undefined) {
        last.content[last.content.length - 1] = { text: `${prev.text}\n${next.text}` };
        last.content.push(...blocks.slice(1));
      } else {
        last.content.push(...blocks);
      }
    } else {
      turns.push({ role, content: [...blocks] });
    }
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      add("user", [
        {
          toolResult: {
            toolUseId: m.toolCallId ?? "",
            content: [{ text: m.content || "(no result)" }],
            status: m.isError ? "error" : "success",
          },
        },
      ]);
      continue;
    }
    const blocks: ContentBlock[] = [];
    if (m.content.trim()) blocks.push({ text: m.content });
    for (const call of m.toolCalls ?? []) {
      blocks.push({ toolUse: { toolUseId: call.id, name: call.name, input: call.input as DocumentType } });
    }
    add(m.role, blocks);
  }
  if (turns[0]?.role === "assistant") turns.unshift({ role: "user", content: [{ text: "(The caller has connected.)" }] });
  return { system, messages: turns };
}

/** Amazon Bedrock via the Converse streaming API, so any Converse-capable model works. */
export class BedrockLLM implements LLMProvider {
  readonly id: string;
  private readonly client: SendOnly;

  constructor(private readonly options: BedrockOptions) {
    this.id = `bedrock/${options.modelId}`;
    this.client = options.client ?? new BedrockRuntimeClient({ region: options.region });
  }

  async *stream({ messages, signal, maxTokens, temperature, tools }: LLMStreamOptions): AsyncIterable<string | ToolCall> {
    const conversation = toBedrockConversation(messages);
    const usesTools = Boolean(tools?.length) || conversation.messages.some((m) => m.content?.some((b) => b.toolUse || b.toolResult));
    const response = await this.client.send(
      new ConverseStreamCommand({
        modelId: this.options.modelId,
        system: conversation.system,
        messages: conversation.messages,
        inferenceConfig: { maxTokens, temperature },
        guardrailConfig: this.options.guardrail
          ? {
              guardrailIdentifier: this.options.guardrail.id,
              guardrailVersion: this.options.guardrail.version,
              // Check each piece before it is spoken, not after.
              streamProcessingMode: "sync",
            }
          : undefined,
        // Converse needs the tool list whenever the history contains tool blocks.
        toolConfig: usesTools
          ? {
              tools: (tools ?? []).map((t) => ({
                toolSpec: { name: t.name, description: t.description, inputSchema: { json: t.inputSchema as DocumentType } },
              })),
            }
          : undefined,
      }),
      { abortSignal: signal },
    );
    const pending = new Map<number, { id: string; name: string; json: string }>();
    for await (const event of response.stream ?? []) {
      if (signal.aborted) return;
      const start = event.contentBlockStart;
      if (start?.start?.toolUse) {
        pending.set(start.contentBlockIndex ?? 0, {
          id: start.start.toolUse.toolUseId ?? "",
          name: start.start.toolUse.name ?? "",
          json: "",
        });
        continue;
      }
      const delta = event.contentBlockDelta;
      if (delta?.delta?.toolUse) {
        const call = pending.get(delta.contentBlockIndex ?? 0);
        if (call) call.json += delta.delta.toolUse.input ?? "";
        continue;
      }
      if (delta?.delta?.text) {
        yield delta.delta.text;
        continue;
      }
      if (event.messageStop?.stopReason === "guardrail_intervened") {
        this.options.onGuardrail?.();
        continue;
      }
      const stop = event.contentBlockStop;
      if (stop) {
        const call = pending.get(stop.contentBlockIndex ?? 0);
        if (call) {
          pending.delete(stop.contentBlockIndex ?? 0);
          yield { type: "tool_call", id: call.id, name: call.name, input: parseArgs(call.json) };
        }
      }
    }
  }
}

/** Tool arguments arrive as a JSON string; a malformed one becomes {} and fails schema validation later. */
export function parseArgs(json: string): Record<string, unknown> {
  if (!json.trim()) return {};
  try {
    const value = JSON.parse(json) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
