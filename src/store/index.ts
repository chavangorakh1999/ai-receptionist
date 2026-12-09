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
];

export interface ConversationStart {
  id: string;
  channel: string;
  business: string;
  startedAt: Date;
  providers: Record<string, string>;
}

export interface ConversationSummary {
  id: string;
  channel: string;
  business: string;
  startedAt: Date;
  endedAt?: Date;
  endReason?: string;
  language?: string;
  messages: number;
  firstCallerMessage?: string;
}

export interface ConversationDetail extends ConversationSummary {
  transcript: ChatMessage[];
  toolExecutions: Array<{ tool: string; args: Record<string, unknown>; status: string; result?: string; at: Date }>;
}

/**
 * Saves every conversation: its transcript (what was actually said, after barge-in truncation),
 * tool calls and results, and how it ended. Saved after every turn, so a crash loses at most one.
 */
export class ConversationStore {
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
      `insert into conversations (id, channel, business, started_at, providers) values ($1, $2, $3, $4, $5)
       on conflict (id) do nothing`,
      [c.id, c.channel, c.business, c.startedAt.toISOString(), JSON.stringify(c.providers)],
    );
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
      if (language) await tx.query("update conversations set language = $2 where id = $1", [id, language]);
    });
  }

  async end(id: string, reason: string, endedAt = new Date()): Promise<void> {
    await this.sql.query("update conversations set ended_at = $2, end_reason = $3 where id = $1 and ended_at is null", [
      id,
      endedAt.toISOString(),
      reason,
    ]);
  }

  async list(limit = 20): Promise<ConversationSummary[]> {
    const { rows } = await this.sql.query<Row>(
      `select c.*,
         (select count(*) from messages m where m.conversation_id = c.id and m.role in ('user', 'assistant') and m.content <> '')::int as message_count,
         (select content from messages m where m.conversation_id = c.id and m.role = 'user' order by seq limit 1) as first_caller_message
       from conversations c order by started_at desc limit $1`,
      [limit],
    );
    return rows.map(toSummary);
  }

  async get(id: string): Promise<ConversationDetail | undefined> {
    const [row] = (await this.sql.query<Row>("select c.*, 0 as message_count from conversations c where id = $1 or id like $2 limit 1", [id, `${id}%`])).rows;
    if (!row) return undefined;
    const messages = await this.sql.query<{ role: ChatMessage["role"]; content: string; tool_calls: ChatMessage["toolCalls"] | null; tool_call_id: string | null; name: string | null; is_error: boolean | null }>(
      "select * from messages where conversation_id = $1 order by seq",
      [row.id],
    );
    const tools = await this.sql.query<{ tool: string; args: Record<string, unknown>; status: string; result: string | null; created_at: string | Date }>(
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
      toolExecutions: tools.rows.map((t) => ({ tool: t.tool, args: t.args, status: t.status, result: t.result ?? undefined, at: new Date(t.created_at) })),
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
  channel: string;
  business: string;
  started_at: string | Date;
  ended_at: string | Date | null;
  end_reason: string | null;
  language: string | null;
  message_count: number;
  first_caller_message?: string | null;
}

function toSummary(r: Row): ConversationSummary {
  return {
    id: r.id,
    channel: r.channel,
    business: r.business,
    startedAt: new Date(r.started_at),
    endedAt: r.ended_at ? new Date(r.ended_at) : undefined,
    endReason: r.end_reason ?? undefined,
    language: r.language ?? undefined,
    messages: Number(r.message_count),
    firstCallerMessage: r.first_caller_message ?? undefined,
  };
}
