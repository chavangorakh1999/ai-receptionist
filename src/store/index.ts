import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { ToolExecution } from "../mcp/gate.js";
import type { ChatMessage } from "../sdk/types.js";

/** The little of Postgres the store needs; both PGlite and node-postgres provide it. */
interface Sql {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  close(): Promise<void>;
  transaction<T>(fn: (tx: Pick<Sql, "query">) => Promise<T>): Promise<T>;
}

/** Postgres schema. workspace_id is on every row so a hosted version can add tenancy without a rewrite. */
const SCHEMA = [
  `create table if not exists conversations (
    id text primary key,
    workspace_id text not null default 'default',
    channel text not null,
    business text not null,
    started_at timestamptz not null,
    ended_at timestamptz,
    end_reason text,
    language text,
    providers jsonb
  )`,
  `create table if not exists messages (
    conversation_id text not null references conversations(id) on delete cascade,
    workspace_id text not null default 'default',
    seq integer not null,
    role text not null,
    content text not null,
    tool_calls jsonb,
    tool_call_id text,
    name text,
    is_error boolean,
    primary key (conversation_id, seq)
  )`,
  `create table if not exists tool_executions (
    id bigserial primary key,
    conversation_id text not null references conversations(id) on delete cascade,
    workspace_id text not null default 'default',
    seq integer not null,
    tool text not null,
    args jsonb not null,
    status text not null,
    is_write boolean not null,
    result text,
    created_at timestamptz not null,
    unique (conversation_id, seq)
  )`,
  `create index if not exists conversations_started on conversations (workspace_id, started_at desc)`,
  // Added after the first release: who called, so a caller's calls can be found together.
  `alter table conversations add column if not exists caller_id text`,
  `create index if not exists conversations_caller on conversations (workspace_id, caller_id, started_at desc)`,
  // Several people can share one number (a family phone): each is a member of that caller id.
  `create table if not exists members (
    id text primary key,
    workspace_id text not null default 'default',
    caller_id text not null,
    name text not null,
    name_key text not null,
    relation text,
    created_at timestamptz not null,
    last_seen_at timestamptz not null,
    unique (workspace_id, caller_id, name_key)
  )`,
  `alter table conversations add column if not exists member_id text references members(id) on delete set null`,
  // The staff inbox: latest activity, and whether a person is wanted ("requested") or has taken over ("staff").
  `alter table conversations add column if not exists updated_at timestamptz`,
  `alter table conversations add column if not exists handoff text`,
  `alter table conversations add column if not exists handoff_reason text`,
  `create index if not exists conversations_updated on conversations (workspace_id, updated_at desc)`,
];

export type Handoff = "requested" | "staff";
export type InboxView = "needs_person" | "open" | "all";

export interface Member {
  id: string;
  name: string;
  relation?: string;
  calls: number;
  lastSeenAt: Date;
}

/** "  Rahul  Sharma " → "rahul sharma": how member names are matched. */
export function nameKey(name: string): string {
  return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export interface ConversationStart {
  id: string;
  /** Tenancy: every query is scoped to one workspace. */
  workspaceId?: string;
  /** The same person across calls (see CallContext.callerId). */
  callerId?: string;
  channel: string;
  business: string;
  startedAt: Date;
  providers: Record<string, string>;
}

export interface ConversationSummary {
  id: string;
  callerId?: string;
  /** Who on that number the conversation was with, once they said. */
  memberName?: string;
  channel: string;
  business: string;
  startedAt: Date;
  endedAt?: Date;
  endReason?: string;
  language?: string;
  messages: number;
  firstCallerMessage?: string;
  /** Latest activity (a message saved, started, ended). */
  updatedAt?: Date;
  handoff?: Handoff;
  handoffReason?: string;
  /** The latest thing said, for the inbox list. */
  lastMessage?: { role: "user" | "assistant"; content: string };
}

export interface ConversationDetail extends ConversationSummary {
  transcript: ChatMessage[];
  toolExecutions: Array<{ tool: string; args: Record<string, unknown>; status: string; write: boolean; result?: string; at: Date }>;
}

/**
 * Saves every conversation: its transcript (what was actually said, after barge-in truncation),
 * tool calls and results, and how it ended. Saved after every turn, so a crash loses at most one.
 */
export class ConversationStore {
  private readonly listeners = new Set<(id: string) => void>();

  private constructor(
    private readonly sql: Sql,
    readonly kind: "embedded" | "postgres",
  ) {}

  /**
   * DATABASE_URL → that Postgres server. Otherwise an embedded Postgres (PGlite) in `dataDir`,
   * or in memory when dataDir is "memory".
   */
  static async open(options: { databaseUrl?: string; dataDir?: string }): Promise<ConversationStore> {
    let store: ConversationStore;
    if (options.databaseUrl) {
      const { default: pg } = await import("pg");
      const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 4 });
      store = new ConversationStore(
        {
          query: async (text, params) => ({ rows: (await pool.query(text, params)).rows }),
          close: () => pool.end(),
          transaction: async (fn) => {
            const client = await pool.connect();
            try {
              await client.query("begin");
              const result = await fn({ query: async (text, params) => ({ rows: (await client.query(text, params)).rows }) });
              await client.query("commit");
              return result;
            } catch (err) {
              await client.query("rollback").catch(() => undefined);
              throw err;
            } finally {
              client.release();
            }
          },
        },
        "postgres",
      );
    } else {
      const { PGlite } = await import("@electric-sql/pglite");
      const dir = options.dataDir ?? "data/pglite";
      if (dir !== "memory") mkdirSync(dir, { recursive: true });
      const db = new PGlite(dir === "memory" ? undefined : dir);
      store = new ConversationStore(
        {
          query: (text, params) => db.query(text, params) as never,
          close: () => db.close(),
          transaction: (fn) => db.transaction((tx) => fn({ query: (text, params) => tx.query(text, params) as never })),
        },
        "embedded",
      );
    }
    for (const statement of SCHEMA) await store.sql.query(statement);
    return store;
  }

  async start(c: ConversationStart): Promise<void> {
    await this.sql.query(
      `insert into conversations (id, workspace_id, caller_id, channel, business, started_at, providers, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $6) on conflict (id) do nothing`,
      [c.id, c.workspaceId ?? "default", c.callerId ?? null, c.channel, c.business, c.startedAt.toISOString(), JSON.stringify(c.providers)],
    );
    this.changed(c.id);
  }

  /** Called with a conversation's id whenever it changes (for the inbox's live view). Returns an unsubscribe. */
  subscribe(listener: (id: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(id: string): void {
    for (const listener of this.listeners) {
      try {
        listener(id);
      } catch {
        // a listener's failure is its own
      }
    }
  }

  /**
   * Replaces the stored transcript with the current one (the history changes in place after a
   * barge-in) and appends tool executions not yet saved.
   */
  async save(id: string, transcript: readonly ChatMessage[], executions: readonly SavedExecution[], language?: string): Promise<void> {
    await this.sql.transaction(async (tx) => {
      await tx.query("delete from messages where conversation_id = $1", [id]);
      for (const [seq, m] of transcript.entries()) {
        await tx.query(
          `insert into messages (conversation_id, seq, role, content, tool_calls, tool_call_id, name, is_error)
           values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [id, seq, m.role, m.content, m.toolCalls ? JSON.stringify(m.toolCalls) : null, m.toolCallId ?? null, m.name ?? null, m.isError ?? null],
        );
      }
      for (const [seq, e] of executions.entries()) {
        await tx.query(
          `insert into tool_executions (conversation_id, seq, tool, args, status, is_write, result, created_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (conversation_id, seq) do nothing`,
          [id, seq, e.tool, JSON.stringify(e.args), e.status, e.write, e.result?.slice(0, 4000) ?? null, new Date(e.at).toISOString()],
        );
      }
      await tx.query("update conversations set updated_at = $2, language = coalesce($3, language) where id = $1", [id, new Date().toISOString(), language ?? null]);
    });
    this.changed(id);
  }

  /**
   * Retention: deletes conversations with no activity for `days` days (their messages and tool runs
   * go with them) and the people known by name who haven't been in touch since.
   */
  async purge(days: number, now = new Date()): Promise<{ conversations: number; members: number }> {
    const cutoff = new Date(now.getTime() - days * 86400000).toISOString();
    const conversations = await this.sql.query<{ id: string }>(
      "delete from conversations where coalesce(ended_at, updated_at, started_at) < $1 returning id",
      [cutoff],
    );
    const members = await this.sql.query<{ id: string }>("delete from members where last_seen_at < $1 returning id", [cutoff]);
    for (const { id } of conversations.rows) this.changed(id);
    return { conversations: conversations.rows.length, members: members.rows.length };
  }

  async end(id: string, reason: string, endedAt = new Date()): Promise<void> {
    await this.sql.query("update conversations set ended_at = $2, end_reason = $3, updated_at = $2 where id = $1 and ended_at is null", [
      id,
      endedAt.toISOString(),
      reason,
    ]);
    this.changed(id);
  }

  /** Marks that a person is wanted ("requested"), has taken over ("staff"), or neither (undefined). */
  async setHandoff(id: string, handoff: Handoff | undefined, reason?: string): Promise<void> {
    await this.sql.query(
      "update conversations set handoff = $2, handoff_reason = case when $2::text is null then null else coalesce($3, handoff_reason) end, updated_at = $4 where id = $1",
      [id, handoff ?? null, reason?.slice(0, 300) ?? null, new Date().toISOString()],
    );
    this.changed(id);
  }

  /**
   * The staff inbox, latest activity first: conversations that want a person, those still open,
   * or everything.
   */
  async inbox(options: { view?: InboxView; limit?: number; workspaceId?: string } = {}): Promise<ConversationSummary[]> {
    const view = options.view ?? "all";
    const where =
      view === "needs_person" ? "and c.handoff is not null" : view === "open" ? "and (c.ended_at is null or c.handoff = 'staff')" : "";
    const { rows } = await this.sql.query<Row>(
      `select c.*, (select name from members where members.id = c.member_id) as member_name,
         (select count(*) from messages m where m.conversation_id = c.id and m.role in ('user', 'assistant') and m.content <> '')::int as message_count,
         (select content from messages m where m.conversation_id = c.id and m.role = 'user' order by seq limit 1) as first_caller_message,
         (select json_build_object('role', role, 'content', content) from messages m
            where m.conversation_id = c.id and m.role in ('user', 'assistant') and m.content <> '' order by seq desc limit 1) as last_message
       from conversations c
       where c.workspace_id = $2 ${where}
       order by coalesce(c.updated_at, c.started_at) desc limit $1`,
      [Math.min(Math.max(options.limit ?? 50, 1), 200), options.workspaceId ?? "default"],
    );
    return rows.map(toSummary);
  }

  /** Recent calls, newest first; only one caller's with `callerId`. */
  async list(limit = 20, filter: { callerId?: string; workspaceId?: string } = {}): Promise<ConversationSummary[]> {
    const { rows } = await this.sql.query<Row>(
      `select c.*, (select name from members where members.id = c.member_id) as member_name,
         (select count(*) from messages m where m.conversation_id = c.id and m.role in ('user', 'assistant') and m.content <> '')::int as message_count,
         (select content from messages m where m.conversation_id = c.id and m.role = 'user' order by seq limit 1) as first_caller_message
       from conversations c
       where c.workspace_id = $2 and ($3::text is null or c.caller_id = $3)
       order by started_at desc limit $1`,
      [limit, filter.workspaceId ?? "default", filter.callerId ?? null],
    );
    return rows.map(toSummary);
  }

  /**
   * A caller's earlier calls (newest first, without `excludeId`), for context in a new call.
   * Scoped to the workspace and caller: nothing from anyone else's conversations.
   */
  async callerHistory(
    callerId: string,
    options: { workspaceId?: string; excludeId?: string; limit?: number; sinceDays?: number } = {},
  ): Promise<ConversationDetail[]> {
    const since = new Date(Date.now() - (options.sinceDays ?? 90) * 86400000).toISOString();
    const { rows } = await this.sql.query<{ id: string }>(
      `select id from conversations
       where workspace_id = $1 and caller_id = $2 and id <> $3 and started_at >= $4
       order by started_at desc limit $5`,
      [options.workspaceId ?? "default", callerId, options.excludeId ?? "", since, options.limit ?? 3],
    );
    const details = await Promise.all(rows.map((r) => this.get(r.id, { exact: true })));
    return details.filter((d): d is ConversationDetail => d !== undefined);
  }

  /** The people known under one caller id (e.g. a family sharing a phone), most recently seen first. */
  async members(callerId: string, workspaceId = "default"): Promise<Member[]> {
    const { rows } = await this.sql.query<{ id: string; name: string; relation: string | null; last_seen_at: string | Date; calls: number }>(
      `select m.*, (select count(*) from conversations c where c.member_id = m.id)::int as calls
       from members m where m.workspace_id = $1 and m.caller_id = $2 order by m.last_seen_at desc`,
      [workspaceId, callerId],
    );
    return rows.map((r) => ({ id: r.id, name: r.name, relation: r.relation ?? undefined, calls: Number(r.calls), lastSeenAt: new Date(r.last_seen_at) }));
  }

  /**
   * Records who on this number the conversation is with. The same name (or a fuller form of it:
   * "Rahul" then "Rahul Sharma") is the same member; a new name adds a member to the number.
   */
  async identifyMember(
    conversationId: string,
    callerId: string,
    name: string,
    options: { relation?: string; workspaceId?: string; now?: Date } = {},
  ): Promise<{ member: Member; isNew: boolean }> {
    const workspaceId = options.workspaceId ?? "default";
    const now = (options.now ?? new Date()).toISOString();
    const key = nameKey(name);
    const display = name.normalize("NFKC").trim().replace(/\s+/g, " ");
    if (!key) throw new Error("A name is needed");
    return this.sql.transaction(async (tx) => {
      const owner = await tx.query("select 1 from conversations where id = $1 and workspace_id = $2 and caller_id = $3", [
        conversationId,
        workspaceId,
        callerId,
      ]);
      if (!owner.rows.length) throw new Error("That conversation is not with this caller");
      const { rows } = await tx.query<{ id: string; name: string; name_key: string; relation: string | null }>(
        "select id, name, name_key, relation from members where workspace_id = $1 and caller_id = $2",
        [workspaceId, callerId],
      );
      const exact = rows.find((r) => r.name_key === key);
      const partial = rows.filter((r) => r.name_key.startsWith(`${key} `) || key.startsWith(`${r.name_key} `));
      const match = exact ?? (partial.length === 1 ? partial[0] : undefined);
      let id: string;
      if (match) {
        id = match.id;
        const fuller = key.length > match.name_key.length && !rows.some((r) => r.name_key === key);
        await tx.query(
          "update members set last_seen_at = $2, name = $3, name_key = $4, relation = coalesce($5, relation) where id = $1",
          [id, now, fuller ? display : match.name, fuller ? key : match.name_key, options.relation ?? null],
        );
      } else {
        id = randomUUID();
        await tx.query(
          `insert into members (id, workspace_id, caller_id, name, name_key, relation, created_at, last_seen_at)
           values ($1, $2, $3, $4, $5, $6, $7, $7)`,
          [id, workspaceId, callerId, display, key, options.relation ?? null, now],
        );
      }
      await tx.query("update conversations set member_id = $2 where id = $1", [conversationId, id]);
      const [m] = (
        await tx.query<{ name: string; relation: string | null; last_seen_at: string | Date; calls: number }>(
          "select m.*, (select count(*) from conversations c where c.member_id = m.id)::int as calls from members m where id = $1",
          [id],
        )
      ).rows;
      return {
        member: { id, name: m!.name, relation: m!.relation ?? undefined, calls: Number(m!.calls), lastSeenAt: new Date(m!.last_seen_at) },
        isNew: !match,
      };
    });
  }

  async get(id: string, options: { exact?: boolean } = {}): Promise<ConversationDetail | undefined> {
    const [row] = (
      await this.sql.query<Row>(
        `select c.*, 0 as message_count, (select name from members where members.id = c.member_id) as member_name
         from conversations c where id = $1 or ($3 = false and id like $2) limit 1`,
        [
        id,
        `${id.replace(/[%_\\]/g, "")}%`,
        Boolean(options.exact),
      ])
    ).rows;
    if (!row) return undefined;
    const messages = await this.sql.query<{ role: ChatMessage["role"]; content: string; tool_calls: ChatMessage["toolCalls"] | null; tool_call_id: string | null; name: string | null; is_error: boolean | null }>(
      "select * from messages where conversation_id = $1 order by seq",
      [row.id],
    );
    const tools = await this.sql.query<{ tool: string; args: Record<string, unknown>; status: string; is_write: boolean; result: string | null; created_at: string | Date }>(
      "select * from tool_executions where conversation_id = $1 order by seq",
      [row.id],
    );
    return {
      ...toSummary({ ...row, message_count: messages.rows.length }),
      transcript: messages.rows.map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.tool_calls ? { toolCalls: m.tool_calls } : {}),
        ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
        ...(m.name ? { name: m.name } : {}),
        ...(m.is_error !== null ? { isError: m.is_error } : {}),
      })),
      toolExecutions: tools.rows.map((t) => ({ tool: t.tool, args: t.args, status: t.status, write: t.is_write, result: t.result ?? undefined, at: new Date(t.created_at) })),
    };
  }

  /**
   * One conversation's recorder for VoiceSession. Saves run one at a time; a save asked for while
   * one is running is folded into the next. A failed save is logged and never breaks the call.
   */
  recorder(start: ConversationStart, onError: (err: unknown) => void): ConversationRecorder {
    let chain: Promise<unknown> = this.start(start).catch(onError);
    let pending: { transcript: ChatMessage[]; executions: SavedExecution[]; language?: string } | undefined;
    const run = (fn: () => Promise<unknown>) => (chain = chain.then(fn).catch(onError));
    return {
      save: (transcript, executions, language) => {
        const queued = pending !== undefined;
        pending = { transcript: transcript.map((m) => ({ ...m })), executions: [...executions], language };
        if (queued) return;
        void run(async () => {
          const snapshot = pending;
          pending = undefined;
          if (snapshot) await this.save(start.id, snapshot.transcript, snapshot.executions, snapshot.language);
        });
      },
      end: (reason) => run(() => this.end(start.id, reason)).then(() => undefined),
      flush: () => chain.then(() => undefined),
    };
  }

  close(): Promise<void> {
    return this.sql.close();
  }
}

/** What VoiceSession reports about its conversation. */
export interface ConversationRecorder {
  save(transcript: readonly ChatMessage[], executions: readonly SavedExecution[], language?: string): void;
  end(reason: string): Promise<void>;
  /** Resolves when every save asked for so far has finished. */
  flush(): Promise<void>;
}

export type SavedExecution = ToolExecution & { result?: string };

interface Row {
  id: string;
  caller_id: string | null;
  member_name?: string | null;
  channel: string;
  business: string;
  started_at: string | Date;
  ended_at: string | Date | null;
  end_reason: string | null;
  language: string | null;
  message_count: number;
  first_caller_message?: string | null;
  updated_at?: string | Date | null;
  handoff?: string | null;
  handoff_reason?: string | null;
  last_message?: { role: "user" | "assistant"; content: string } | string | null;
}

function toSummary(r: Row): ConversationSummary {
  return {
    id: r.id,
    callerId: r.caller_id ?? undefined,
    memberName: r.member_name ?? undefined,
    channel: r.channel,
    business: r.business,
    startedAt: new Date(r.started_at),
    endedAt: r.ended_at ? new Date(r.ended_at) : undefined,
    endReason: r.end_reason ?? undefined,
    language: r.language ?? undefined,
    messages: Number(r.message_count),
    firstCallerMessage: r.first_caller_message ?? undefined,
    updatedAt: r.updated_at ? new Date(r.updated_at) : undefined,
    handoff: r.handoff === "requested" || r.handoff === "staff" ? r.handoff : undefined,
    handoffReason: r.handoff_reason ?? undefined,
    lastMessage: r.last_message ? (typeof r.last_message === "string" ? JSON.parse(r.last_message) : r.last_message) : undefined,
  };
}
