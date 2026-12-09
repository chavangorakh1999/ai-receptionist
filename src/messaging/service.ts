import { randomUUID } from "node:crypto";
import { callerNotes } from "../agent/caller-context.js";
import { checkReply } from "../agent/guard.js";
import { type BusinessConfig, LANGUAGE_NAMES } from "../config/business.js";
import { buildMessageSystemPrompt, type TextChannel } from "../config/prompt-text.js";
import { phoneCallerId } from "../identity/phone.js";
import { identifyCallerTool } from "../identity/tool.js";
import { KnowledgeBase } from "../knowledge/index.js";
import { ToolGate } from "../mcp/gate.js";
import type { CallContext } from "../mcp/host.js";
import type { LocalTool } from "../mcp/toolset.js";
import { ToolSet } from "../mcp/toolset.js";
import type { McpHost } from "../mcp/host.js";
import type { ChatMessage, LLMProvider, ToolCall } from "../sdk/types.js";
import type { Logger } from "../voice/session.js";
import type { ConversationRecorder, ConversationStore } from "../store/index.js";
import { CHECK_MARKER, END_CALL_MARKER } from "../voice/end-call.js";
import { detectLanguage, localized } from "../voice/language.js";

export interface IncomingMessage {
  channel: TextChannel;
  /** The sender: a phone number in any format (WhatsApp ids work too), or any id for chat. */
  from: string;
  text: string;
  workspaceId?: string;
}

export interface MessageReply {
  conversationId: string;
  text: string;
  tools: Array<{ name: string; status: string }>;
}

export interface MessagingOptions {
  /** Read on every message, so business.yaml edits apply without a restart. */
  config: () => BusinessConfig;
  llm: LLMProvider;
  log: Logger;
  store?: ConversationStore;
  mcpHost?: McpHost;
  /** Built-in tools available to every conversation (e.g. search_knowledge). */
  localTools?: LocalTool[];
  knowledge?: { base: KnowledgeBase; inline: boolean };
  defaultCountryCode?: string;
  now?: () => number;
  /** Per sender: at most this many messages per 10 minutes (default 30); extra ones are ignored. */
  rateLimit?: number;
}

interface Conversation {
  id: string;
  channel: TextChannel;
  context: CallContext;
  history: ChatMessage[];
  gate?: ToolGate;
  recorder?: ConversationRecorder;
  notes?: string;
  turn: number;
  lastAt: number;
  language: string;
}

const MAX_TEXT = 2000;
const LLM_TIMEOUT_MS = 30000;

/**
 * Text conversations on WhatsApp, SMS and chat. Each sender (a phone number) has one open
 * conversation at a time, continued while messages keep coming within messages.session_minutes.
 * Uses the same tools, policy engine, knowledge, outcome guard and saved conversations as calls.
 */
export class MessagingService {
  private readonly open = new Map<string, Conversation>();
  /** One message at a time per sender, so replies come in order and history stays consistent. */
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly recent = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(private readonly options: MessagingOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Who a sender is: the same id a phone call from that number gets. */
  callerFor(channel: TextChannel, from: string): { callerId: string; callerVerified: boolean } {
    const phone = phoneCallerId(from, this.options.defaultCountryCode);
    if (phone) return { callerId: phone, callerVerified: true }; // the carrier, WhatsApp or your own system vouches for it
    return { callerId: `${channel}:${from.replace(/[^A-Za-z0-9_.:@+-]/g, "").slice(0, 80)}`, callerVerified: false };
  }

  /** Answers one message. Returns undefined when it is ignored (empty, or over the rate limit). */
  async handle(message: IncomingMessage): Promise<MessageReply | undefined> {
    const text = message.text.trim().slice(0, MAX_TEXT);
    if (!text) return undefined;
    const { callerId } = this.callerFor(message.channel, message.from);
    if (!this.allow(callerId)) {
      this.options.log.warn({ caller: callerId }, "message ignored: rate limit");
      return undefined;
    }
    const previous = this.locks.get(callerId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.reply(message, text));
    this.locks.set(callerId, run);
    try {
      return await run;
    } finally {
      if (this.locks.get(callerId) === run) this.locks.delete(callerId);
    }
  }

  /** The reply for a message that isn't text (voice note, photo), in the sender's language if known. */
  unsupportedReply(channel: TextChannel, from: string): string {
    const config = this.options.config();
    const open = this.open.get(this.callerFor(channel, from).callerId);
    return localized(config.messages.unsupported_reply, open?.language ?? config.agent.languages[0] ?? "en", config.agent.languages[0] ?? "en");
  }

  /** Ends conversations idle for longer than session_minutes (also done lazily on the next message). */
  async sweep(): Promise<void> {
    const minutes = this.options.config().messages.session_minutes;
    for (const [callerId, c] of this.open) {
      if (this.now() - c.lastAt > minutes * 60000) await this.finish(callerId, c, "inactive");
    }
  }

  async close(): Promise<void> {
    for (const [callerId, c] of this.open) await this.finish(callerId, c, "server stopped");
  }

  private allow(callerId: string): boolean {
    const limit = this.options.rateLimit ?? 30;
    const since = this.now() - 10 * 60000;
    const times = (this.recent.get(callerId) ?? []).filter((t) => t > since);
    if (times.length >= limit) return false;
    times.push(this.now());
    this.recent.set(callerId, times);
    return true;
  }

  private async finish(callerId: string, c: Conversation, reason: string): Promise<void> {
    this.open.delete(callerId);
    await c.recorder?.end(reason);
    await c.recorder?.flush();
  }

  private async conversation(message: IncomingMessage, config: BusinessConfig): Promise<Conversation> {
    const who = this.callerFor(message.channel, message.from);
    const existing = this.open.get(who.callerId);
    if (existing && this.now() - existing.lastAt <= config.messages.session_minutes * 60000) return existing;
    if (existing) await this.finish(who.callerId, existing, "inactive");

    const id = randomUUID();
    const context: CallContext & { callerId: string } = { conversationId: id, workspaceId: message.workspaceId ?? "default", channel: message.channel, ...who };
    const { store, mcpHost } = this.options;
    const local = [...(this.options.localTools ?? []), ...(store ? [identifyCallerTool(store, context)] : [])];
    const gate = mcpHost?.tools.length || local.length
      ? new ToolGate(new ToolSet(mcpHost, local), this.now, context, { minConfirmTtlSeconds: 900 })
      : undefined;
    const recorder = store?.recorder(
      {
        id,
        workspaceId: context.workspaceId,
        callerId: who.callerId,
        channel: message.channel,
        business: config.business.name,
        startedAt: new Date(this.now()),
        providers: { llm: this.options.llm.id },
      },
      (err) => this.options.log.warn({ err, conversation: id }, "could not save the conversation"),
    );
    let notes: string | undefined;
    if (store) {
      try {
        const [members, calls] = await Promise.all([
          store.members(who.callerId, context.workspaceId),
          store.callerHistory(who.callerId, { workspaceId: context.workspaceId, excludeId: id, limit: 4 }),
        ]);
        notes = callerNotes(members, calls, config.business.timezone);
      } catch (err) {
        this.options.log.warn({ err }, "could not load the sender's earlier conversations");
      }
    }
    const c: Conversation = {
      id,
      channel: message.channel,
      context,
      history: [],
      gate,
      recorder,
      notes,
      turn: 0,
      lastAt: this.now(),
      language: config.agent.languages[0] ?? "en",
    };
    this.open.set(who.callerId, c);
    this.options.log.info({ conversation: id, caller: who.callerId, channel: message.channel }, "conversation started");
    return c;
  }

  private async reply(message: IncomingMessage, text: string): Promise<MessageReply> {
    const config = this.options.config();
    const c = await this.conversation(message, config);
    const fallback = config.agent.languages[0] ?? "en";
    c.turn++;
    c.lastAt = this.now();
    c.language = detectLanguage(text, config.agent.languages) ?? c.language;
    c.history.push({ role: "user", content: text });
    const tools: MessageReply["tools"] = [];
    let reply: string;
    try {
      reply = await this.generate(config, c, text, tools);
    } catch (err) {
      this.options.log.error({ err, conversation: c.id }, "could not reply to a message");
      reply = localized(config.messages.error_reply, c.language, fallback);
    }
    c.history.push({ role: "assistant", content: reply });
    c.lastAt = this.now();
    c.recorder?.save(c.history, c.gate?.executions ?? [], c.language);
    return { conversationId: c.id, text: reply, tools };
  }

  private async generate(config: BusinessConfig, c: Conversation, text: string, toolLog: MessageReply["tools"]): Promise<string> {
    const { knowledge } = this.options;
    const system = buildMessageSystemPrompt(config, c.channel, new Date(this.now()), {
      hasTools: Boolean(c.gate?.hasBusinessTools),
      knowledge: knowledge?.inline ? KnowledgeBase.format(knowledge.base.chunks) : undefined,
      knowledgeSearch: Boolean(knowledge && !knowledge.inline),
      caller: c.notes ? { recap: c.notes, verified: c.context.callerVerified } : undefined,
    });
    const languageName = LANGUAGE_NAMES[c.language] ?? c.language;
    const notes: ChatMessage[] = [{ role: "system", content: `Language note: they are writing in ${languageName}. Reply in ${languageName}, in the script they use.` }];
    const found = knowledge && !knowledge.inline ? knowledge.base.search(text, 3) : [];
    if (found.length) notes.unshift({ role: "system", content: `Knowledge that may help (from the business's documents):\n\n${KnowledgeBase.format(found)}` });

    const gate = c.gate;
    const ctx = { turnId: c.turn, callerText: text, language: c.language, defaultLanguage: config.agent.languages[0] ?? "en" };
    const ask = async (extra: ChatMessage[] = [], temperature?: number) => {
      let words = "";
      const calls: ToolCall[] = [];
      for await (const piece of this.options.llm.stream({
        messages: [{ role: "system", content: system }, ...c.history, ...notes, ...extra],
        signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
        maxTokens: 600,
        temperature,
        tools: gate?.specs(),
      })) {
        if (typeof piece === "string") words += piece;
        else calls.push(piece);
      }
      return { words: clean(words), calls };
    };

    for (let round = 0; ; round++) {
      const { words, calls } = await ask();
      if (!calls.length) return this.guard(config, c, words, ask);
      // Tool round: run each call through the policy engine, in order.
      const overLimit = !gate || round >= gate.maxRounds;
      const results: ChatMessage[] = [];
      let confirmText: string | undefined;
      for (const call of calls) {
        const outcome = overLimit
          ? { status: "refused" as const, content: JSON.stringify({ tool: call.name, status: "refused", reason: "too_many_steps" }) }
          : await gate.handle(call, ctx);
        toolLog.push({ name: call.name, status: outcome.status });
        this.options.log.info({ conversation: c.id, tool: call.name, status: outcome.status }, "tool call");
        results.push({ role: "tool", toolCallId: call.id, name: call.name, content: outcome.content, isError: outcome.status !== "ok" && outcome.status !== "needs_confirmation" });
        if (outcome.status === "needs_confirmation" && !confirmText) confirmText = (outcome as { confirmText?: string }).confirmText;
      }
      c.history.push({ role: "assistant", content: words, toolCalls: calls }, ...results);
      // The server words the confirmation, so the sender confirms exactly what will run.
      if (confirmText) return confirmText;
      if (overLimit) {
        const final = await ask([{ role: "system", content: "No more tool calls now. Answer with what you have." }]);
        return this.guard(config, c, final.words, ask);
      }
    }
  }

  /** The outcome guard: no "it's booked" unless a tool really did it. One retry, then a safe line. */
  private async guard(
    config: BusinessConfig,
    c: Conversation,
    words: string,
    ask: (extra?: ChatMessage[], temperature?: number) => Promise<{ words: string; calls: ToolCall[] }>,
  ): Promise<string> {
    const executions = c.gate?.executions ?? [];
    if (!words) return localized(config.messages.error_reply, c.language, config.agent.languages[0] ?? "en");
    if (checkReply(words, executions).ok) return words;
    {
      this.options.log.warn({ conversation: c.id, claim: checkReply(words, executions).claim }, "outcome guard: unbacked claim");
      const retry = await ask(
        [
          { role: "assistant", content: words },
          { role: "system", content: "Correction: no tool has done that in this conversation, so it hasn't happened. Rewrite your reply without saying it was done; offer to do it or to have someone follow up." },
        ],
        0.3,
      );
      if (retry.words && !retry.calls.length && checkReply(retry.words, executions).ok) return retry.words;
    }
    return localized(config.voice.unverified_claim_reply, c.language, config.agent.languages[0] ?? "en");
  }
}

/** Voice-only markers never belong in a text reply. */
function clean(text: string): string {
  return text.split(END_CALL_MARKER).join("").split(CHECK_MARKER).join("").trim();
}
