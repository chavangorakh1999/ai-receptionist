import type { ConverseStreamCommand } from "@aws-sdk/client-bedrock-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BedrockLLM, toBedrockConversation } from "../src/plugins/llm-bedrock.js";
import { OpenAICompatibleLLM, toOpenAIMessages } from "../src/plugins/llm-openai-compatible.js";
import type { ChatMessage, ToolCall } from "../src/sdk/types.js";

const signal = new AbortController().signal;
const tools = [{ name: "check_availability", description: "Free slots", inputSchema: { type: "object", properties: { date: { type: "string" } } } }];
const history: ChatMessage[] = [
  { role: "system", content: "You are Priya." },
  { role: "assistant", content: "Hello." },
  { role: "user", content: "Slots tomorrow?" },
  { role: "assistant", content: "", toolCalls: [{ type: "tool_call", id: "t1", name: "check_availability", input: { date: "2026-12-11" } }] },
  { role: "tool", toolCallId: "t1", name: "check_availability", content: '{"status":"ok"}' },
  { role: "user", content: "And Saturday?" },
];

async function collect(iterable: AsyncIterable<string | ToolCall>) {
  const out: Array<string | ToolCall> = [];
  for await (const x of iterable) out.push(x);
  return out;
}

afterEach(() => vi.unstubAllGlobals());

describe("Bedrock tools", () => {
  it("puts tool calls on the assistant turn and results on the next user turn", () => {
    const { messages } = toBedrockConversation(history);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(messages[3]!.content![0]).toEqual({ toolUse: { toolUseId: "t1", name: "check_availability", input: { date: "2026-12-11" } } });
    expect(messages[4]!.content).toEqual([
      { toolResult: { toolUseId: "t1", content: [{ text: '{"status":"ok"}' }], status: "success" } },
      { text: "And Saturday?" },
    ]);
  });

  it("sends the tool list and assembles streamed tool calls", async () => {
    const sent: ConverseStreamCommand[] = [];
    const client = {
      async send(command: ConverseStreamCommand) {
        sent.push(command);
        return {
          stream: (async function* () {
            yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Sure." } } };
            yield { contentBlockStart: { contentBlockIndex: 1, start: { toolUse: { toolUseId: "t9", name: "check_availability" } } } };
            yield { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '{"date":' } } } };
            yield { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '"2026-12-12"}' } } } };
            yield { contentBlockStop: { contentBlockIndex: 1 } };
          })(),
        } as never;
      },
    };
    const llm = new BedrockLLM({ region: "ap-south-1", modelId: "m", client });
    const out = await collect(llm.stream({ messages: history, signal, tools }));
    expect(out).toEqual(["Sure.", { type: "tool_call", id: "t9", name: "check_availability", input: { date: "2026-12-12" } }]);
    expect(sent[0]!.input.toolConfig!.tools![0]!.toolSpec!.name).toBe("check_availability");
  });
});

describe("OpenAI-compatible tools", () => {
  it("formats tool calls and results as Chat Completions messages", () => {
    const out = toOpenAIMessages(history) as Array<Record<string, unknown>>;
    expect(out[3]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "t1", type: "function", function: { name: "check_availability", arguments: '{"date":"2026-12-11"}' } }],
    });
    expect(out[4]).toEqual({ role: "tool", tool_call_id: "t1", content: '{"status":"ok"}' });
  });

  it("assembles streamed tool calls", async () => {
    const chunks = [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "check_avail", arguments: "" } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "ability", arguments: '{"date":"2026-' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '12-12"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ];
    let body = "";
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = String(init.body);
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");
    });
    const llm = new OpenAICompatibleLLM({ apiKey: "k", model: "m" });
    const out = await collect(llm.stream({ messages: history, signal, tools }));
    expect(out).toEqual([{ type: "tool_call", id: "c1", name: "check_availability", input: { date: "2026-12-12" } }]);
    expect(JSON.parse(body).tools[0].function.name).toBe("check_availability");
  });
});
