import { performance } from "node:perf_hooks";
import { buildVoiceSystemPrompt, LANGUAGE_NAMES, sttLanguage, type BusinessConfig } from "../config/business.js";
import { checkReply } from "../agent/guard.js";
import { inspectInput, inspectReply, SafetyState } from "../agent/safety.js";
import { KnowledgeBase } from "../knowledge/index.js";
import type { ToolGate } from "../mcp/gate.js";
import type { ChatMessage, PcmChunk, Providers, STTEvent, STTStream, ToolCall } from "../sdk/types.js";
import type { ConversationRecorder } from "../store/index.js";
import { AsyncQueue, isAbortError, pcmDurationMs } from "./audio.js";
import { CHECK_MARKER, EndCallFilter, MarkerFilter } from "./end-call.js";
import { detectLanguage, localized, type Localized } from "./language.js";
import { SentenceChunker } from "./sentence-chunker.js";

/** Why the agent hung up; sent to the browser and logged. */
export type HangupReason = "silence" | "conversation finished" | "time limit" | "abuse";

export const INPUT_SAMPLE_RATE = 16000;

export type SessionState = "connecting" | "listening" | "thinking" | "speaking" | "ended";

/** Messages the server sends to the browser (JSON). Audio is sent as binary frames. */
export type ServerMessage =
  | {
      type: "ready";
      inputSampleRate: number;
      outputSampleRate: number;
      business: string;
      providers: Record<string, string>;
      /** This caller has called before and their earlier calls are part of the prompt. */
      returningCaller: boolean;
    }
  | { type: "state"; state: SessionState }
  | { type: "user_interim"; text: string }
  | { type: "user_final"; turnId: number; text: string; language: string }
  | { type: "assistant_sentence"; turnId: number; text: string }
  | { type: "assistant_interrupted"; turnId: number; spokenText: string }
  | { type: "audio_start"; turnId: number }
  | { type: "agent_done"; turnId: number }
  | { type: "clear"; turnId: number }
  | { type: "metrics"; metrics: TurnMetrics }
  | { type: "hangup"; reason: HangupReason }
  | { type: "tool"; turnId: number; name: string; status: string }
  | { type: "error"; message: string };

/** Messages the browser sends (JSON). Microphone audio is sent as binary frames. */
export type ClientMessage =
  | { type: "cleared"; turnId: number; playedMs: number }
  | { type: "playback_idle" }
  | { type: "text"; text: string }
  | { type: "hangup" };

export interface Transport {
  sendJson(message: ServerMessage): void;
  sendAudio(chunk: PcmChunk): void;
  close(): void;
}

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface TurnMetrics {
  turnId: number;
  kind: "greeting" | "reply" | "reprompt" | "goodbye" | "error";
  /** All values are ms after the end of the caller's turn was detected (or the turn began). */
  llmFirstTokenMs?: number;
  firstChunkMs?: number;
  ttsFirstAudioMs?: number;
  firstAudioMs?: number;
  /** When a thinking sound ("hmm…") started playing, if one was used. */
  fillerMs?: number;
  /** When a "let me check" line started playing, if the reply needed live information. */
  checkingMs?: number;
  /** The outcome guard stopped a reply that claimed an action no tool performed. */
  guarded?: boolean;
  totalMs: number;
  audioMs: number;
  chars: number;
  interrupted: boolean;
}

interface Clip {
  text: string;
  audio: PcmChunk[];
}

interface Segment {
  /** Empty for a thinking sound, which is heard but not part of the reply. */
  text: string;
  audioMs: number;
  /** False while the segment's audio is still arriving from the TTS. */
  done?: boolean;
  /** A pre-rendered "hmm…" or "let me check" line, not part of the model's answer. */
  clip?: boolean;
}

interface Turn {
  id: number;
  kind: TurnMetrics["kind"];
  abort: AbortController;
  startedAt: number;
  userText?: string;
  fixedText?: string;
  after?: "hangup";
  hangupReason?: HangupReason;
  text: string;
  segments: Segment[];
  sentAudioMs: number;
  firstAudioSentAt?: number;
  finished: boolean;
  interrupted: boolean;
  serverDone: boolean;
  historyIndex?: number;
  marks: { llmFirstToken?: number; firstChunk?: number; ttsFirstAudio?: number; firstAudio?: number; filler?: number; checking?: number };
  fillerTimer?: NodeJS.Timeout;
  usedFiller?: boolean;
  usedChecking?: boolean;
  /** Tool calls and results from this turn are in the history. */
  usedTools?: boolean;
  guarded?: boolean;
  clearTimer?: NodeJS.Timeout;
}

export interface VoiceSessionOptions {
  config: BusinessConfig;
  providers: Providers;
  transport: Transport;
  logger: Logger;
  /** How long to wait for the browser to report how much audio it played after a barge-in. */
  clearAckTimeoutMs?: number;
  /** Overrides voice.max_call_seconds (e.g. per plan in a hosted setup, or in tests). */
  maxCallMs?: number;
  /** The business's MCP tools for this conversation, behind the policy engine. */
  tools?: ToolGate;
  /** The knowledge folder. `inline`: small enough to go into the prompt whole; otherwise searched per turn. */
  knowledge?: { base: KnowledgeBase; inline: boolean };
  /** Saves the conversation after every turn and when it ends. */
  recorder?: ConversationRecorder;
  /**
   * Someone who has called before: a recap of their earlier calls (loaded before the greeting, given
   * up after 1.5 s) and whether the channel vouches for who they are.
   */
  caller?: { verified: boolean; recap: () => Promise<string | undefined> };
  /** The caller's number when the phone network or WhatsApp vouches for it, so tools can use it without asking. */
  callerNumber?: string;
  /** Flags the conversation for staff (an emergency, a stopped reply, an abusive caller), with the reason. */
  onFlag?: (reason: string) => void;
}

export class VoiceSession {
  private readonly config: BusinessConfig;
  private readonly providers: Providers;
  private readonly transport: Transport;
  private readonly log: Logger;
  private readonly clearAckTimeoutMs: number;
  private readonly callerNumber?: string;
  private readonly maxCallMs: number;
  private readonly tools?: ToolGate;
  private readonly knowledge?: { base: KnowledgeBase; inline: boolean };
  private readonly recorder?: ConversationRecorder;
  private systemPrompt: string;
  private readonly caller?: VoiceSessionOptions["caller"];
  private callerKnown = false;

  private state: SessionState = "connecting";
  private stt?: STTStream;
  private history: ChatMessage[] = [];
  private pendingUser = "";
  private interim = "";
  private turnCounter = 0;
  /** The agent turn currently being generated or streamed. */
  private turn?: Turn;
  /** The last turn whose audio may still be playing in the browser. */
  private playingTurn?: Turn;
  private clientPlaying = false;
  private awaitingClear = new Map<number, Turn>();
  private silenceTimer?: NodeJS.Timeout;
  private silencePrompts = 0;
  private consecutiveFailures = 0;
  private closed = false;
  /** Pre-rendered thinking sounds, so they can play instantly. */
  /** Pre-rendered thinking sounds and "let me check" lines, per language ("*" = any), so they play instantly. */
  private clips: Record<"filler" | "checking", Map<string, Clip[]>> = { filler: new Map(), checking: new Map() };
  private lastClip: Record<"filler" | "checking", string | undefined> = { filler: undefined, checking: undefined };
  /** The language the caller is speaking (base code, e.g. "hi"); starts as the business's first language. */
  private callerLanguage: string;
  private pendingSttLanguages: string[] = [];
  private lastTurnUsedFiller = false;
  private callTimer?: NodeJS.Timeout;
  private hardStopTimer?: NodeJS.Timeout;
  private timeUp = false;
  private readonly safety = new SafetyState();
  private readonly onFlag?: (reason: string) => void;

  constructor(options: VoiceSessionOptions) {
    this.config = options.config;
    this.providers = options.providers;
    this.transport = options.transport;
    this.log = options.logger;
    this.clearAckTimeoutMs = options.clearAckTimeoutMs ?? 1500;
    this.callerNumber = options.callerNumber;
    this.onFlag = options.onFlag;
    this.maxCallMs = options.maxCallMs ?? this.config.voice.max_call_seconds * 1000;
    this.tools = options.tools?.hasTools ? options.tools : undefined;
    this.knowledge = options.knowledge;
    this.recorder = options.recorder;
    this.caller = options.caller;
    this.systemPrompt = buildVoiceSystemPrompt(this.config, new Date(), this.promptOptions());
    this.callerLanguage = this.config.agent.languages[0] ?? "en";
  }

  private promptOptions() {
    return {
      hasTools: Boolean(this.tools?.hasBusinessTools),
      knowledge: this.knowledge?.inline ? KnowledgeBase.format(this.knowledge.base.chunks) : undefined,
      knowledgeSearch: Boolean(this.knowledge && !this.knowledge.inline),
      callerNumber: this.callerNumber,
    };
  }

  /** A fixed line in the caller's language. */
  private line(value: Localized<string>, language = this.callerLanguage): string {
    return localized(value, language, this.config.agent.languages[0] ?? "en");
  }

  get language(): string {
    return this.callerLanguage;
  }

  /** Read-only view of the conversation, for tests and debugging. */
  get transcript(): readonly ChatMessage[] {
    return this.history;
  }

  get currentState(): SessionState {
    return this.state;
  }

  /** Whether this caller's earlier calls are part of the prompt. */
  get returningCaller(): boolean {
    return this.callerKnown;
  }

  async start(): Promise<void> {
    if (this.caller) {
      let timer: NodeJS.Timeout | undefined;
      const recap = await Promise.race([
        this.caller.recap().catch((err: unknown) => {
          this.log.warn({ err }, "could not load the caller's earlier calls");
          return undefined;
        }),
        new Promise<undefined>((r) => {
          timer = globalThis.setTimeout(r, 1500) as unknown as NodeJS.Timeout;
        }),
      ]);
      clearTimeout(timer);
      if (recap) {
        this.callerKnown = true;
        this.systemPrompt = buildVoiceSystemPrompt(this.config, new Date(), {
          ...this.promptOptions(),
          caller: { recap, verified: this.caller.verified },
        });
      }
      if (this.closed) return;
    }
    this.stt = await this.providers.stt.open({
      language: sttLanguage(this.config),
      languages: this.config.agent.languages,
      sampleRate: INPUT_SAMPLE_RATE,
      onEvent: (event) => this.onSttEvent(event),
    });
    if (this.closed) {
      await this.stt.close();
      return;
    }
    this.transport.sendJson({
      type: "ready",
      inputSampleRate: INPUT_SAMPLE_RATE,
      outputSampleRate: this.providers.tts.sampleRate,
      business: this.config.business.name,
      providers: { stt: this.providers.stt.id, llm: this.providers.llm.id, tts: this.providers.tts.id },
      returningCaller: this.callerKnown,
    });
    this.log.info({ providers: [this.providers.stt.id, this.providers.llm.id, this.providers.tts.id] }, "call started");
    void this.runTurn({ kind: "greeting", fixedText: this.line(this.config.agent.greeting, this.config.agent.languages[0]) });
    void this.prepareClips();
    this.callTimer = setTimeout(() => this.onTimeLimit(), this.maxCallMs);
  }

  /** The call reached max_call_seconds: wrap up once the agent finishes what it is saying. */
  private onTimeLimit(): void {
    if (this.closed) return;
    this.timeUp = true;
    this.log.info({ maxCallMs: this.maxCallMs }, "call time limit reached");
    if (!this.isAgentActive()) this.wrapUp();
    // If the caller keeps talking over the wrap-up, hang up anyway.
    this.hardStopTimer = setTimeout(() => this.hangUp("time limit"), 30000);
  }

  private wrapUp(): void {
    if (this.closed || (this.turn && !this.turn.finished && this.turn.hangupReason === "time limit")) return;
    void this.runTurn({
      kind: "goodbye",
      fixedText: this.line(this.config.voice.time_limit_message),
      after: "hangup",
      hangupReason: "time limit",
    });
  }

  private hangUp(reason: HangupReason): void {
    if (this.closed) return;
    this.transport.sendJson({ type: "hangup", reason });
    void this.close(reason);
    this.transport.close();
  }

  /** Render the thinking sounds and "let me check" lines once per call; a failure just means none play. */
  private async prepareClips(): Promise<void> {
    const signal = AbortSignal.timeout(20000);
    const sources: ["filler" | "checking", string[] | Record<string, string[]>][] = [
      ["checking", this.config.voice.checking_phrases],
    ];
    if (this.config.voice.thinking_filler_ms > 0) sources.unshift(["filler", this.config.voice.thinking_fillers]);
    for (const [kind, configured] of sources) {
      const byLanguage: [string, string[]][] = Array.isArray(configured)
        ? [["*", configured]]
        : Object.entries(configured).filter(([lang]) => this.config.agent.languages.includes(lang));
      for (const [lang, texts] of byLanguage) {
        for (const text of texts) {
          if (this.closed) return;
          try {
            const audio: PcmChunk[] = [];
            const language = lang === "*" ? undefined : lang;
            for await (const chunk of this.providers.tts.synthesize(text, { signal, language })) audio.push(chunk);
            const map = this.clips[kind];
            if (audio.length) map.set(lang, [...(map.get(lang) ?? []), { text, audio }]);
          } catch (err) {
            this.log.warn({ err, text }, `could not prepare ${kind} clip`);
          }
        }
      }
    }
  }

  private pickClip(kind: "filler" | "checking"): Clip | undefined {
    const map = this.clips[kind];
    const available = map.get(this.callerLanguage) ?? map.get("*") ?? [];
    const fresh = available.filter((c) => c.text !== this.lastClip[kind]);
    const choices = fresh.length ? fresh : available;
    const clip = choices[Math.floor(Math.random() * choices.length)];
    if (clip) this.lastClip[kind] = clip.text;
    return clip;
  }

  /** Play a thinking sound while the reply is still being prepared (a person's "hmm…"). */
  private playFiller(turn: Turn): void {
    if (turn.abort.signal.aborted || turn.sentAudioMs > 0 || this.lastTurnUsedFiller) return;
    const clip = this.pickClip("filler");
    if (!clip) return;
    turn.usedFiller = true;
    turn.marks.filler = performance.now() - turn.startedAt;
    this.sendClip(turn, clip, "");
  }

  /** The reply needs live information: say "let me check" straight away, like a person reaching for the schedule. */
  private playChecking(turn: Turn): void {
    if (turn.abort.signal.aborted || turn.usedChecking || answerText(turn.segments)) return;
    clearTimeout(turn.fillerTimer);
    const clip = this.pickClip("checking");
    if (!clip) return;
    turn.usedChecking = true;
    turn.marks.checking = performance.now() - turn.startedAt;
    this.transport.sendJson({ type: "assistant_sentence", turnId: turn.id, text: clip.text });
    this.sendClip(turn, clip, clip.text);
  }

  /** `text` is what goes into the transcript: empty for sounds that aren't words of the reply. */
  private sendClip(turn: Turn, clip: Clip, text: string): void {
    const segment: Segment = { text, audioMs: 0, clip: true };
    turn.segments.push(segment);
    this.startAudio(turn);
    for (const chunk of clip.audio) {
      const ms = pcmDurationMs(chunk, this.providers.tts.sampleRate);
      segment.audioMs += ms;
      turn.sentAudioMs += ms;
      this.transport.sendAudio(chunk);
    }
  }

  /** Every complete reply: the outcome guard, then the business's reply rules. */
  private async guardReply(text: string, turn: Turn, retry: () => Promise<string>): Promise<string> {
    const reply = await this.guardClaims(text, turn, retry);
    return this.checkSafety(reply, turn) ?? reply;
  }

  /**
   * The business's reply rules (never_say, check_prices): undefined when the text may be said,
   * otherwise the line to say instead (the conversation may be flagged for staff).
   */
  private checkSafety(text: string, turn: Turn): string | undefined {
    const verdict = inspectReply(text, this.config.guardrails, () => this.replySources());
    if (verdict.ok) return undefined;
    turn.guarded = true;
    this.log.warn({ turnId: turn.id, guardrail: verdict.rule, detail: verdict.detail }, "guardrail: reply stopped");
    if (verdict.flag) this.flag(verdict.flag);
    return this.line(verdict.reply);
  }

  /** What the model was given this call: where an amount it says must come from. */
  private replySources(): string {
    const tools = this.history.filter((m) => m.role === "tool").map((m) => m.content);
    const knowledge = this.knowledge && !this.knowledge.inline ? this.knowledge.base.chunks.map((c) => c.text) : [];
    return [this.systemPrompt, ...tools, ...knowledge].join("\n");
  }

  private flag(reason: string): void {
    try {
      this.onFlag?.(reason);
    } catch (err) {
      this.log.warn({ err }, "could not flag the conversation");
    }
  }

  /** The outcome guard for a complete reply: retry once with a correction, else a safe line. */
  private async guardClaims(text: string, turn: Turn, retry: () => Promise<string>): Promise<string> {
    const executions = this.tools?.executions ?? [];
    const verdict = checkReply(text, executions);
    if (verdict.ok) return text;
    turn.guarded = true;
    this.log.warn({ turnId: turn.id, claim: verdict.claim }, "outcome guard: unbacked claim, retrying");
    try {
      const second = (await retry()).trim();
      if (second && checkReply(second, executions).ok) return second;
    } catch (err) {
      if (isAbortError(err)) throw err;
      this.log.warn({ err }, "outcome guard retry failed");
    }
    return this.line(this.config.voice.unverified_claim_reply);
  }

  private startAudio(turn: Turn): void {
    if (turn.firstAudioSentAt !== undefined) return;
    turn.firstAudioSentAt = performance.now();
    this.transport.sendJson({ type: "audio_start", turnId: turn.id });
    this.playingTurn = turn;
    this.clientPlaying = true;
    this.setState("speaking");
  }

  /** Microphone audio from the browser: PCM16 mono at INPUT_SAMPLE_RATE. */
  handleAudio(chunk: PcmChunk): void {
    if (this.closed || !this.stt) return;
    this.stt.write(chunk);
  }

  handleMessage(message: ClientMessage): void {
    if (this.closed) return;
    switch (message.type) {
      case "cleared": {
        const turn = this.awaitingClear.get(message.turnId);
        if (turn) this.finalizeInterrupted(turn, message.playedMs);
        break;
      }
      case "playback_idle":
        this.onPlaybackIdle();
        break;
      case "text": {
        const text = message.text.trim();
        if (!text) return;
        this.clearSilenceTimer();
        if (this.isAgentActive()) this.interrupt("typed message");
        const merged = `${this.pendingUser} ${text}`.trim();
        this.pendingUser = "";
        void this.runTurn({ kind: "reply", userText: merged });
        break;
      }
      case "hangup":
        void this.close("caller hung up");
        break;
    }
  }

  async close(reason = "closed"): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearSilenceTimer();
    clearTimeout(this.callTimer);
    clearTimeout(this.hardStopTimer);
    this.turn?.abort.abort();
    for (const t of this.awaitingClear.values()) clearTimeout(t.clearTimer);
    this.setState("ended");
    this.log.info({ reason, turns: this.history.length }, "call ended");
    this.persist();
    void this.recorder?.end(reason);
    try {
      await this.stt?.close();
    } catch (err) {
      this.log.warn({ err }, "error closing STT stream");
    }
  }

  // ------------------------------------------------------------------ STT

  private onSttEvent(event: STTEvent): void {
    if (this.closed) return;
    switch (event.type) {
      case "speech_started":
        this.clearSilenceTimer();
        break;
      case "interim":
        this.interim = event.text;
        if (event.text) {
          this.clearSilenceTimer();
          this.transport.sendJson({ type: "user_interim", text: `${this.pendingUser} ${event.text}`.trim() });
          this.maybeBargeIn();
        }
        break;
      case "final":
        this.interim = "";
        if (event.text) {
          this.clearSilenceTimer();
          this.pendingUser = `${this.pendingUser} ${event.text}`.trim();
          if (event.language) this.pendingSttLanguages.push(event.language);
          this.transport.sendJson({ type: "user_interim", text: this.pendingUser });
          this.maybeBargeIn();
        }
        break;
      case "end_of_turn": {
        const text = `${this.pendingUser} ${this.interim}`.trim();
        if (!text) return;
        if (this.isAgentActive()) this.interrupt("end of caller turn");
        // interrupt() may have restored an unanswered user message into pendingUser.
        const merged = `${this.pendingUser} ${this.interim}`.trim();
        this.pendingUser = "";
        this.interim = "";
        void this.runTurn({ kind: "reply", userText: merged });
        break;
      }
      case "error":
        this.log.error({ err: event.error }, "STT error");
        this.transport.sendJson({ type: "error", message: `Speech recognition error: ${event.error.message}` });
        break;
    }
  }

  private isAgentActive(): boolean {
    return Boolean(this.turn && !this.turn.finished) || this.clientPlaying;
  }

  private maybeBargeIn(): void {
    if (!this.isAgentActive()) return;
    const heard = `${this.pendingUser} ${this.interim}`.trim();
    const words = heard.split(/\s+/).filter(Boolean);
    if (words.length < this.config.voice.barge_in_min_words) return;
    if (this.looksLikeEcho(words)) {
      this.log.info({ heard }, "ignored likely echo of agent audio");
      return;
    }
    this.interrupt("caller barge-in");
  }

  /** If most of what we "heard" is the agent's own current words, it is speaker echo, not the caller. */
  private looksLikeEcho(words: string[]): boolean {
    const turn = this.turn ?? this.playingTurn;
    if (!turn) return false;
    const agentWords = new Set(
      normalizeWords(`${turn.text} ${turn.fixedText ?? ""} ${turn.segments.map((s) => s.text).join(" ")}`),
    );
    if (agentWords.size === 0) return false;
    const heard = normalizeWords(words.join(" "));
    if (heard.length === 0) return false;
    const overlap = heard.filter((w) => agentWords.has(w)).length / heard.length;
    return overlap >= 0.8 && heard.length >= 3;
  }

  // ------------------------------------------------------------------ turns

  /** Says a fixed line, in the caller's language, as a turn of its own (e.g. when a transfer fails). */
  say(text: Localized<string>): void {
    if (this.closed) return;
    if (this.isAgentActive()) this.interrupt("system line");
    void this.runTurn({ kind: "reply", fixedText: this.line(text) });
  }

  private async runTurn(input: {
    kind: TurnMetrics["kind"];
    userText?: string;
    fixedText?: string;
    after?: "hangup";
    hangupReason?: HangupReason;
  }): Promise<void> {
    if (this.closed) return;
    this.clearSilenceTimer();
    // A previous interrupted turn that the browser never acknowledged: settle it now so history stays ordered.
    for (const pending of [...this.awaitingClear.values()]) this.finalizeInterrupted(pending, undefined);

    const turn: Turn = {
      id: ++this.turnCounter,
      kind: input.kind,
      abort: new AbortController(),
      startedAt: performance.now(),
      userText: input.userText,
      fixedText: input.fixedText,
      after: input.after,
      hangupReason: input.hangupReason,
      text: "",
      segments: [],
      sentAudioMs: 0,
      finished: false,
      interrupted: false,
      serverDone: false,
      marks: {},
    };
    this.turn = turn;
    const { signal } = turn.abort;

    if (input.userText !== undefined) {
      this.silencePrompts = 0;
      const detected = detectLanguage(input.userText, this.config.agent.languages, this.pendingSttLanguages);
      if (detected) this.callerLanguage = detected;
      this.pendingSttLanguages = [];
      this.history.push({ role: "user", content: input.userText });
      this.transport.sendJson({ type: "user_final", turnId: turn.id, text: input.userText, language: this.callerLanguage });
      this.log.info({ turnId: turn.id, text: input.userText }, "caller");
      if (input.fixedText === undefined) {
        // Checked in code before the model sees it: emergencies, self-harm, abuse get a fixed answer.
        const verdict = inspectInput(input.userText, this.config.guardrails, this.safety);
        if (verdict) {
          this.log.warn({ turnId: turn.id, guardrail: verdict.kind, rule: "rule" in verdict ? verdict.rule : undefined }, "guardrail: caller input");
          if (verdict.flag) this.flag(verdict.flag);
          const end = verdict.kind === "abuse" && verdict.end;
          input = { ...input, fixedText: this.line(verdict.reply), ...(end ? { after: "hangup" as const, hangupReason: "abuse" as const } : {}) };
          turn.fixedText = input.fixedText;
          turn.after = input.after;
          turn.hangupReason = input.hangupReason;
          turn.guarded = true;
        }
      }
    }
    this.setState("thinking");

    if (input.fixedText === undefined && this.config.voice.thinking_filler_ms > 0) {
      turn.fillerTimer = setTimeout(() => this.playFiller(turn), this.config.voice.thinking_filler_ms);
    }
    const turnContext: Record<string, unknown> = {};
    const queue = new AsyncQueue<string>();
    const chunker = new SentenceChunker();
    const endCall = new EndCallFilter();
    const check = new MarkerFilter(CHECK_MARKER);
    const elapsed = () => performance.now() - turn.startedAt;

    const producer = (async () => {
      try {
        if (input.fixedText !== undefined) {
          turn.text = input.fixedText;
          for (const c of [...chunker.push(`${input.fixedText} `), ...chunker.flush()]) queue.push(c);
          return;
        }
        const languageName = LANGUAGE_NAMES[this.callerLanguage] ?? this.callerLanguage;
        const languageNote: ChatMessage = {
          role: "system",
          content: `Language note: the caller is speaking ${languageName}. Reply in natural spoken ${languageName}, reactions included.`,
        };
        const complete = this.config.voice.reply_mode === "complete";
        const tools = this.tools;
        // Large knowledge folders: the parts matching what the caller said ride along with this turn only.
        const found = this.knowledge && !this.knowledge.inline && input.userText ? this.knowledge.base.search(input.userText, 3) : [];
        const knowledgeNote: ChatMessage[] = found.length
          ? [{ role: "system", content: `Knowledge that may help (from the business's documents):\n\n${KnowledgeBase.format(found)}` }]
          : [];
        // Stream mode: each sentence passes the outcome guard before it is spoken.
        let blocked = false;
        const emit = (sentence: string) => {
          if (blocked) return;
          turn.marks.firstChunk ??= elapsed();
          const verdict = checkReply(sentence, this.tools?.executions ?? []);
          if (!verdict.ok) {
            blocked = true;
            turn.guarded = true;
            this.log.warn({ turnId: turn.id, claim: verdict.claim }, "outcome guard: unbacked claim stopped");
            queue.push(this.line(this.config.voice.unverified_claim_reply));
            return;
          }
          const safe = this.checkSafety(sentence, turn);
          if (safe !== undefined) {
            blocked = true;
            queue.push(safe);
            return;
          }
          queue.push(sentence);
        };
        const maxRounds = tools?.maxRounds ?? 0;
        // Model → tools → model, until it answers in words (bounded by limits.max_rounds_per_turn).
        for (let round = 0; ; round++) {
          const messages: ChatMessage[] = [
            { role: "system", content: this.systemPrompt },
            ...this.history,
            ...knowledgeNote,
            languageNote,
          ];
          const calls: ToolCall[] = [];
          let roundText = "";
          for await (const raw of this.providers.llm.stream({
            messages,
            signal,
            maxTokens: 300,
            temperature: 0.7,
            tools: tools?.specs(),
          })) {
            if (signal.aborted) return;
            turn.marks.llmFirstToken ??= elapsed();
            if (typeof raw !== "string") {
              calls.push(raw);
              continue;
            }
            const delta = endCall.push(check.push(raw));
            if (check.found) this.playChecking(turn);
            roundText += delta;
            turn.text += delta;
            if (complete) continue; // speak only once the whole reply is ready
            for (const c of chunker.push(delta)) emit(c);
          }
          if (!calls.length || !tools) break;

          const ctx = {
            turnId: turn.id,
            callerText: input.userText ?? "",
            language: this.callerLanguage,
            defaultLanguage: this.config.agent.languages[0] ?? "en",
          };
          const overLimit = round >= maxRounds;
          if (!overLimit && calls.some((c) => tools.willRun(c, ctx))) this.playChecking(turn);
          // Run calls one at a time (a booking after a lookup must see its result) and never abandon a
          // started call: an interrupted turn still records what a tool did.
          const results: ChatMessage[] = [];
          let confirmText: string | undefined;
          for (const call of calls) {
            const outcome = overLimit
              ? {
                  status: "refused" as const,
                  tool: call.name,
                  content: JSON.stringify({ tool: call.name, status: "refused", reason: "too_many_steps" }),
                }
              : await tools.handle(call, ctx);
            this.log.info({ turnId: turn.id, tool: call.name, status: outcome.status }, "tool call");
            this.transport.sendJson({ type: "tool", turnId: turn.id, name: call.name, status: outcome.status });
            results.push({
              role: "tool",
              toolCallId: call.id,
              name: call.name,
              content: outcome.content,
              isError: outcome.status !== "ok" && outcome.status !== "needs_confirmation",
            });
            if (outcome.status === "needs_confirmation" && !confirmText) confirmText = (outcome as { confirmText?: string }).confirmText;
          }
          this.history.push({ role: "assistant", content: roundText.trim(), toolCalls: calls }, ...results);
          turn.usedTools = true;
          if (complete) turn.text = ""; // words written before a tool call aren't spoken; the tool's answer is
          if (signal.aborted) return;

          if (confirmText) {
            // The server, not the model, words the read-back, so the caller confirms exactly what will run.
            turn.text = confirmText;
            if (!complete) for (const c of [...chunker.push(`${confirmText} `), ...chunker.flush()]) queue.push(c);
            break;
          }
          if (overLimit) {
            turn.text = this.line(this.config.voice.error_reply);
            if (!complete) for (const c of [...chunker.push(`${turn.text} `), ...chunker.flush()]) queue.push(c);
            break;
          }
        }
        if (complete && turn.usedTools && !turn.text.trim() && !endCall.found) {
          turn.text = this.line(this.config.voice.error_reply); // tools ran but the model said nothing
        }
        const rest = endCall.push(check.flush()) + endCall.flush();
        if (check.found) this.playChecking(turn);
        turn.text += rest;
        if (endCall.found) {
          // The model decided the conversation is over: hang up after its goodbye has played.
          turn.after = "hangup";
          turn.hangupReason = "conversation finished";
        }
        if (complete) {
          let whole = turn.text.trim();
          if (whole) {
            whole = await this.guardReply(whole, turn, async () => {
              // One more try, told exactly what was wrong; tool calls in it are ignored.
              const retryEnd = new EndCallFilter();
              const retryCheck = new MarkerFilter(CHECK_MARKER);
              let text = "";
              const note: ChatMessage = {
                role: "system",
                content: `Your draft reply said "${checkReply(whole, this.tools?.executions ?? []).claim}", but no tool result in this conversation shows that happened. Rewrite the reply without claiming it. If the caller wants it done, use the right tool (it may need their confirmation) or offer to have the staff call back.`,
              };
              for await (const raw of this.providers.llm.stream({
                messages: [{ role: "system", content: this.systemPrompt }, ...this.history, ...knowledgeNote, languageNote, note],
                signal,
                maxTokens: 300,
                temperature: 0.3,
                tools: tools?.specs(),
              })) {
                if (typeof raw === "string") text += retryEnd.push(retryCheck.push(raw));
              }
              text += retryEnd.push(retryCheck.flush()) + retryEnd.flush();
              return text;
            });
            turn.text = whole;
            turn.marks.firstChunk ??= elapsed();
            queue.push(whole);
          }
          return;
        }
        for (const c of [...chunker.push(rest), ...chunker.flush()]) emit(c);
      } finally {
        queue.close();
      }
    })();

    const consumer = (async () => {
      for await (const sentence of queue) {
        if (signal.aborted) return;
        const previousText = replyText(turn.segments);
        const ttsStartedAt = performance.now();
        let segment: Segment | undefined;
        for await (const chunk of this.providers.tts.synthesize(sentence, {
          signal,
          previousText,
          language: this.callerLanguage,
          turnContext,
        })) {
          if (signal.aborted) return;
          if (!segment) {
            clearTimeout(turn.fillerTimer);
            segment = { text: sentence, audioMs: 0, done: false };
            turn.segments.push(segment);
            turn.marks.ttsFirstAudio ??= performance.now() - ttsStartedAt;
            this.transport.sendJson({ type: "assistant_sentence", turnId: turn.id, text: sentence });
          }
          turn.marks.firstAudio ??= elapsed();
          this.startAudio(turn);
          const ms = pcmDurationMs(chunk, this.providers.tts.sampleRate);
          segment.audioMs += ms;
          turn.sentAudioMs += ms;
          this.transport.sendAudio(chunk);
        }
        if (segment) segment.done = true;
      }
    })();

    const [produced, consumed] = await Promise.allSettled([producer, consumer]);
    clearTimeout(turn.fillerTimer);
    if (input.kind === "reply") this.lastTurnUsedFiller = Boolean(turn.usedFiller);
    let failed = false;
    for (const result of [produced, consumed]) {
      if (result.status === "rejected" && !isAbortError(result.reason) && !signal.aborted) {
        failed = true;
        const err = result.reason as Error;
        this.log.error({ err, turnId: turn.id }, "turn failed");
        this.transport.sendJson({ type: "error", message: err.message });
      }
    }
    if (consumed.status === "rejected" && !signal.aborted) turn.abort.abort();

    if (turn.finished || this.closed) return; // interrupted or call ended while running
    turn.finished = true;
    turn.serverDone = true;
    if (this.turn === turn) this.turn = undefined;

    const finalText = replyText(turn.segments);
    if (finalText) {
      turn.historyIndex = this.history.push({ role: "assistant", content: finalText }) - 1;
      this.log.info({ turnId: turn.id, text: finalText }, "agent");
    }
    this.transport.sendJson({ type: "agent_done", turnId: turn.id });
    this.emitMetrics(turn);

    if (failed && !answerText(turn.segments) && input.fixedText === undefined) {
      // A caller on the phone never sees an error message: say something instead of going silent.
      this.consecutiveFailures++;
      this.clientPlaying = false;
      if (this.consecutiveFailures >= 3) {
        void this.runTurn({ kind: "goodbye", fixedText: this.line(this.config.voice.goodbye), after: "hangup", hangupReason: "silence" });
      } else {
        void this.runTurn({ kind: "error", fixedText: this.line(this.config.voice.error_reply) });
      }
      return;
    }
    if (!failed && input.fixedText === undefined) this.consecutiveFailures = 0;

    if (turn.sentAudioMs === 0) {
      // Nothing to play (empty reply): go straight back to listening.
      this.clientPlaying = false;
      this.afterPlayback(turn);
    }
  }

  private onPlaybackIdle(): void {
    this.clientPlaying = false;
    const turn = this.playingTurn;
    if (turn && turn.serverDone && !turn.interrupted) {
      this.playingTurn = undefined;
      this.afterPlayback(turn);
    }
  }

  private afterPlayback(turn: Turn): void {
    if (this.closed) return;
    if (turn.after === "hangup") {
      this.hangUp(turn.hangupReason ?? "silence");
      return;
    }
    if (this.timeUp && !this.turn) {
      this.wrapUp();
      return;
    }
    if (!this.turn) {
      this.setState("listening");
      this.startSilenceTimer();
    }
  }

  /** Stop the agent: abort generation, flush browser audio, keep history truthful. */
  private interrupt(reason: string): void {
    const active = this.turn && !this.turn.finished ? this.turn : undefined;
    const target = active ?? (this.clientPlaying ? this.playingTurn : undefined);
    if (!target) return;
    this.log.info({ turnId: target.id, reason, sentAudioMs: Math.round(target.sentAudioMs) }, "interrupt");
    this.clearSilenceTimer();

    target.interrupted = true;
    target.finished = true;
    target.abort.abort();
    clearTimeout(target.fillerTimer);
    if (this.turn === target) this.turn = undefined;
    if (this.playingTurn === target) this.playingTurn = undefined;
    this.clientPlaying = false;

    if (!answerText(target.segments) && !target.usedTools) {
      // At most a "hmm…" or "let me check" was played: stop it; the caller's words carry over.
      if (target.sentAudioMs > 0) this.transport.sendJson({ type: "clear", turnId: target.id });
      // The caller heard nothing of this turn. Withdraw the user message it answered so it
      // merges with what the caller is saying now, instead of leaving an unanswered turn.
      if (target.userText !== undefined) {
        const last = this.history.at(-1);
        if (last?.role === "user" && last.content === target.userText) this.history.pop();
        this.pendingUser = `${target.userText} ${this.pendingUser}`.trim();
      }
      this.emitMetrics(target);
    } else {
      this.transport.sendJson({ type: "clear", turnId: target.id });
      this.awaitingClear.set(target.id, target);
      target.clearTimer = setTimeout(() => this.finalizeInterrupted(target, undefined), this.clearAckTimeoutMs);
    }
    this.setState("listening");
  }

  /** Record only what the caller actually heard of an interrupted turn. */
  private finalizeInterrupted(turn: Turn, playedMs: number | undefined): void {
    if (!this.awaitingClear.delete(turn.id)) return;
    clearTimeout(turn.clearTimer);
    const estimate =
      turn.firstAudioSentAt === undefined ? 0 : Math.min(turn.sentAudioMs, performance.now() - turn.firstAudioSentAt);
    const heardMs = Math.max(0, Math.min(playedMs ?? estimate, turn.sentAudioMs));
    const spoken = spokenText(turn.segments, heardMs);
    const content = spoken ? `${spoken}…` : "";

    if (turn.historyIndex !== undefined) {
      if (content) this.history[turn.historyIndex] = { role: "assistant", content };
      else this.history.splice(turn.historyIndex, 1);
    } else if (content) {
      this.history.push({ role: "assistant", content });
    }
    this.transport.sendJson({ type: "assistant_interrupted", turnId: turn.id, spokenText: spoken });
    this.log.info({ turnId: turn.id, heardMs: Math.round(heardMs), spoken }, "agent interrupted");
    if (!turn.serverDone) this.emitMetrics(turn);
    else this.persist();
  }

  // ------------------------------------------------------------------ silence

  private startSilenceTimer(): void {
    this.clearSilenceTimer();
    this.silenceTimer = setTimeout(() => {
      if (this.closed || this.isAgentActive() || this.pendingUser || this.interim) return;
      if (this.silencePrompts === 0) {
        this.silencePrompts++;
        void this.runTurn({ kind: "reprompt", fixedText: this.line(this.config.voice.reprompt) });
      } else {
        void this.runTurn({ kind: "goodbye", fixedText: this.line(this.config.voice.goodbye), after: "hangup", hangupReason: "silence" });
      }
    }, this.config.voice.silence_reprompt_ms);
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = undefined;
  }

  // ------------------------------------------------------------------ helpers

  private setState(state: SessionState): void {
    if (this.state === state) return;
    this.state = state;
    this.transport.sendJson({ type: "state", state });
  }

  private emitMetrics(turn: Turn): void {
    const r = (v: number | undefined) => (v === undefined ? undefined : Math.round(v));
    const metrics: TurnMetrics = {
      turnId: turn.id,
      kind: turn.kind,
      llmFirstTokenMs: r(turn.marks.llmFirstToken),
      firstChunkMs: r(turn.marks.firstChunk),
      ttsFirstAudioMs: r(turn.marks.ttsFirstAudio),
      firstAudioMs: r(turn.marks.firstAudio),
      fillerMs: r(turn.marks.filler),
      checkingMs: r(turn.marks.checking),
      guarded: turn.guarded || undefined,
      totalMs: Math.round(performance.now() - turn.startedAt),
      audioMs: Math.round(turn.sentAudioMs),
      chars: turn.text.length,
      interrupted: turn.interrupted,
    };
    this.transport.sendJson({ type: "metrics", metrics });
    this.log.info({ metrics }, "turn metrics");
    this.persist();
  }

  /** Save what has been said so far (after every turn, after a barge-in and at the end). */
  private persist(): void {
    this.recorder?.save(this.history, this.tools?.executions ?? [], this.callerLanguage);
  }
}

/** The model's answer in a turn, without "hmm…" or "let me check" clips. */
function answerText(segments: readonly Segment[]): string {
  return replyText(segments.filter((s) => !s.clip));
}

/** What the agent said in a turn, without thinking sounds. */
function replyText(segments: readonly Segment[]): string {
  return segments
    .map((s) => s.text)
    .filter(Boolean)
    .join(" ")
    .trim();
}

function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** The text of the segments covering the first `heardMs` of audio, cut at a word boundary. */
export function spokenText(segments: readonly Segment[], heardMs: number): string {
  const parts: string[] = [];
  let elapsed = 0;
  for (const segment of segments) {
    if (elapsed + segment.audioMs <= heardMs) {
      if (segment.text) parts.push(segment.text);
      elapsed += segment.audioMs;
      continue;
    }
    // Audio still arriving covers only part of the text: estimate the full length (~15 characters a second).
    const expectedMs = segment.done === false ? Math.max(segment.audioMs, segment.text.length * 65) : segment.audioMs;
    const fraction = expectedMs > 0 ? (heardMs - elapsed) / expectedMs : 0;
    const words = segment.text.split(/\s+/);
    const count = Math.floor(words.length * Math.max(0, fraction));
    if (count > 0) parts.push(words.slice(0, count).join(" "));
    break;
  }
  return parts.join(" ").trim();
}
