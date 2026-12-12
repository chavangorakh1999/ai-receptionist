import { randomUUID } from "node:crypto";
import { callerNotes } from "../agent/caller-context.js";
import { checkReply } from "../agent/guard.js";
import { inspectInput, inspectReply, SafetyState } from "../agent/safety.js";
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
import type { ConversationRecorder, ConversationStore, Handoff } from "../store/index.js";
import { askStaffTool } from "../inbox/ask-staff.js";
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
  /** Sends a staff member's reply on the conversation's channel (from the staff inbox). */
  deliver?: (channel: TextChannel, to: string, text: string) => Promise<void>;
}

/** How long a conversation a person has taken over stays open without messages (WhatsApp's reply window). */
const STAFF_SESSION_MS = 24 * 3600 * 1000;

interface Conversation {
  id: string;
  channel: TextChannel;
  /** The sender as the channel gave it: where staff replies go. */
  from: string;
  /** A person is wanted, or has taken over (then the agent stays quiet). */
  handoff?: Handoff;
  staff?: string;
  context: CallContext;
  history: ChatMessage[];
  gate?: ToolGate;
  recorder?: ConversationRecorder;
  notes?: string;
  turn: number;
  lastAt: number;
  language: string;
  safety: SafetyState;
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
  /** Senders whose conversation was ended for abuse: ignored until this time. */
  private readonly blocked = new Map<string, number>();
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
    const until = this.blocked.get(callerId);
    if (until !== undefined) {
      if (this.now() < until) {
        this.options.log.info({ caller: callerId }, "message ignored: ended for abuse");
        return undefined;
      }
      this.blocked.delete(callerId);
    }
    return this.withLock(callerId, () => this.reply(message, text));
  }

  private async withLock<T>(callerId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(callerId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    this.locks.set(callerId, run);
    try {
      return await run;
    } finally {
      if (this.locks.get(callerId) === run) this.locks.delete(callerId);
    }
  }

  // ---------------------------------------------------------------- staff inbox

  /** What the inbox can do with a conversation right now. */
  status(conversationId: string): { open: boolean; handoff?: Handoff; staff?: string; canReply: boolean } {
    const c = this.byId(conversationId);
    return { open: Boolean(c), handoff: c?.handoff, staff: c?.staff, canReply: Boolean(this.options.deliver) };
  }

  /** A person takes over: the agent stops answering this sender until they hand it back. */
  async takeOver(conversationId: string, staff: string): Promise<{ conversationId: string }> {
    const target = await this.target(conversationId);
    return this.withLock(target.callerId, async () => {
      const c = await this.reopen(target);
      this.markStaff(c, staff);
      return { conversationId: c.id };
    });
  }

  /** Sends a staff member's message to the customer on the conversation's channel (taking over if needed). */
  async staffReply(conversationId: string, text: string, staff: string): Promise<{ conversationId: string }> {
    const body = text.trim().slice(0, MAX_TEXT);
    if (!body) throw new InboxError("The message is empty.");
    const deliver = this.options.deliver;
    if (!deliver) throw new InboxError("Replies can't be sent from here: no channel is set up to send messages.");
    const target = await this.target(conversationId);
    return this.withLock(target.callerId, async () => {
      const c = await this.reopen(target);
      if (c.handoff !== "staff" || c.staff !== staff) this.markStaff(c, staff);
      await deliver(c.channel, c.from, body); // not recorded unless it was sent
      c.history.push({ role: "assistant", content: body, name: `staff:${staff}` });
      c.lastAt = this.now();
      c.recorder?.save(c.history, c.gate?.executions ?? [], c.language);
      this.options.log.info({ conversation: c.id, staff }, "staff reply sent");
      return { conversationId: c.id };
    });
  }

  /** Hands the conversation back to the agent (or clears a request for a person nobody took). */
  async release(conversationId: string, staff: string): Promise<void> {
    const c = this.byId(conversationId);
    if (!c) {
      await this.options.store?.setHandoff(conversationId, undefined);
      return;
    }
    await this.withLock(c.context.callerId!, async () => {
      if (c.handoff === "staff") {
        c.history.push({
          role: "system",
          content: `${staff} from the team has handed the conversation back to you. The messages they sent are shown as yours above; carry on from there, without repeating them.`,
        });
      }
      c.handoff = undefined;
      c.staff = undefined;
      c.lastAt = this.now();
      c.recorder?.save(c.history, c.gate?.executions ?? [], c.language);
      await this.options.store?.setHandoff(c.id, undefined);
    });
  }

  private markStaff(c: Conversation, staff: string): void {
    c.handoff = "staff";
    c.staff = staff;
    c.lastAt = this.now();
    c.history.push({ role: "system", content: `${staff} from the team took over this conversation here and replied to the customer directly; their messages are shown as yours.` });
    c.recorder?.save(c.history, c.gate?.executions ?? [], c.language);
    void this.options.store?.setHandoff(c.id, "staff").catch((err: unknown) => this.options.log.warn({ err }, "could not save the handoff"));
    this.options.log.info({ conversation: c.id, staff }, "staff took over");
  }

  private byId(conversationId: string): Conversation | undefined {
    for (const c of this.open.values()) if (c.id === conversationId) return c;
    return undefined;
  }

  /** The conversation's sender, from memory or the saved record. */
  private async target(conversationId: string): Promise<{ id: string; callerId: string; channel: TextChannel; from: string }> {
    const open = this.byId(conversationId);
    if (open) return { id: open.id, callerId: open.context.callerId!, channel: open.channel, from: open.from };
    const saved = await this.options.store?.get(conversationId, { exact: true });
    if (!saved) throw new InboxError("No such conversation.", 404);
    const channel = saved.channel;
    if (channel !== "whatsapp" && channel !== "sms" && channel !== "chat") throw new InboxError("Calls can't be answered from the inbox; call the customer back instead.");
    if (!saved.callerId) throw new InboxError("This conversation has no sender to reply to.");
    const from = saved.callerId.startsWith("phone:")
      ? channel === "whatsapp"
        ? saved.callerId.slice(7) // WhatsApp ids are the digits without "+"
        : saved.callerId.slice(6)
      : saved.callerId.slice(saved.callerId.indexOf(":") + 1);
    return { id: saved.id, callerId: saved.callerId, channel, from };
  }

  /** The sender's open conversation (which may be newer than the one asked about), or a new one. */
  private async reopen(target: { channel: TextChannel; from: string }): Promise<Conversation> {
    return this.conversation({ channel: target.channel, from: target.from, text: "" }, this.options.config());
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
      if (this.expired(c, minutes)) await this.finish(callerId, c, "inactive");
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

  private expired(c: Conversation, sessionMinutes: number): boolean {
    return this.now() - c.lastAt > (c.handoff === "staff" ? STAFF_SESSION_MS : sessionMinutes * 60000);
  }

  private async finish(callerId: string, c: Conversation, reason: string): Promise<void> {
    this.open.delete(callerId);
    await c.recorder?.end(reason);
    await c.recorder?.flush();
  }

  private async conversation(message: IncomingMessage, config: BusinessConfig): Promise<Conversation> {
    const who = this.callerFor(message.channel, message.from);
    const existing = this.open.get(who.callerId);
    if (existing && !this.expired(existing, config.messages.session_minutes)) return existing;
    if (existing) await this.finish(who.callerId, existing, "inactive");

    const id = randomUUID();
    const context: CallContext & { callerId: string } = { conversationId: id, workspaceId: message.workspaceId ?? "default", channel: message.channel, ...who };
    const { store, mcpHost } = this.options;
    let c!: Conversation;
    const local = [
      ...(this.options.localTools ?? []),
      ...(store
        ? [
            identifyCallerTool(store, context),
            askStaffTool(store, context, {
              onFlag: () => {
                if (!c.handoff) c.handoff = "requested";
              },
            }),
          ]
        : []),
    ];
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
    c = {
      id,
      channel: message.channel,
      from: message.from,
      context,
      history: [],
      gate,
      recorder,
      notes,
      turn: 0,
      lastAt: this.now(),
      language: config.agent.languages[0] ?? "en",
      safety: new SafetyState(),
    };
    this.open.set(who.callerId, c);
    this.options.log.info({ conversation: id, caller: who.callerId, channel: message.channel }, "conversation started");
    return c;
  }

  private async reply(message: IncomingMessage, text: string): Promise<MessageReply | undefined> {
    const config = this.options.config();
    const c = await this.conversation(message, config);
    if (c.handoff === "staff") {
      // A person is handling it: record the message for them, and the agent stays quiet.
      c.history.push({ role: "user", content: text });
      c.lastAt = this.now();
      c.recorder?.save(c.history, c.gate?.executions ?? [], c.language);
      return undefined;
    }
    const fallback = config.agent.languages[0] ?? "en";
    c.turn++;
    c.lastAt = this.now();
    c.language = detectLanguage(text, config.agent.languages) ?? c.language;
    c.history.push({ role: "user", content: text });
    const tools: MessageReply["tools"] = [];
    // Checked in code before the model sees it: emergencies, self-harm, abuse get a fixed answer.
    const verdict = inspectInput(text, config.guardrails, c.safety);
    if (verdict) {
      this.options.log.warn({ conversation: c.id, guardrail: verdict.kind, rule: "rule" in verdict ? verdict.rule : undefined }, "guardrail: message");
      const fixed = localized(verdict.reply, c.language, fallback);
      c.history.push({ role: "assistant", content: fixed });
      c.recorder?.save(c.history, c.gate?.executions ?? [], c.language);
      if (verdict.flag) await this.flag(c, verdict.flag);
      if (verdict.kind === "abuse" && verdict.end) {
        const minutes = config.guardrails.abuse.block_minutes;
        if (minutes > 0) this.blocked.set(c.context.callerId!, this.now() + minutes * 60000);
        await this.finish(c.context.callerId!, c, "abuse");
      }
      return { conversationId: c.id, text: fixed, tools };
    }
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
      callerNumber: c.context.callerVerified && c.context.callerId?.startsWith("phone:") ? c.context.callerId.slice(6) : undefined,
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
      if (!calls.length) return this.safe(config, c, await this.guard(config, c, words, ask), system);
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
        return this.safe(config, c, await this.guard(config, c, final.words, ask), system);
      }
    }
  }

  /** Flags the conversation in the staff inbox (once it is saved, so the flag lands on its row). */
  private async flag(c: Conversation, reason: string): Promise<void> {
    if (!c.handoff) c.handoff = "requested";
    const { store } = this.options;
    if (!store) return;
    try {
      await c.recorder?.flush();
      await store.setHandoff(c.id, c.handoff, reason);
    } catch (err) {
      this.options.log.warn({ err, conversation: c.id }, "could not flag the conversation");
    }
  }

  /** The business's reply rules (never_say, check_prices) on a reply that passed the outcome guard. */
  private async safe(config: BusinessConfig, c: Conversation, words: string, system: string): Promise<string> {
    const verdict = inspectReply(words, config.guardrails, () =>
      [
        system,
        ...c.history.filter((m) => m.role === "tool").map((m) => m.content),
        ...(this.options.knowledge && !this.options.knowledge.inline ? this.options.knowledge.base.chunks.map((k) => k.text) : []),
      ].join("\n"),
    );
    if (verdict.ok) return words;
    this.options.log.warn({ conversation: c.id, guardrail: verdict.rule, detail: verdict.detail }, "guardrail: reply stopped");
    if (verdict.flag) await this.flag(c, verdict.flag);
    return localized(verdict.reply, c.language, config.agent.languages[0] ?? "en");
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

/** A staff action that can't be done, with the reason to show them. */
export class InboxError extends Error {
  constructor(
    message: string,
    readonly statusCode = 409,
  ) {
    super(message);
  }
}
