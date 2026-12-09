import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Logger } from "../voice/session.js";
import { expandEnv, isWrite, ruleFor, type McpConfig, type ServerConfig, type ToolRule } from "./config.js";

/** A tool the model may see: the business's name and description, the server's input schema. */
export interface CatalogueTool {
  /** Name shown to the model (alias, or server__tool). */
  name: string;
  server: string;
  /** The tool's name on its MCP server. */
  tool: string;
  description: string;
  inputSchema: Record<string, unknown>;
  rule: ToolRule;
  write: boolean;
}

export interface ToolCallResult {
  isError: boolean;
  /** Text content of the result, joined. */
  text: string;
  structured?: unknown;
}

export interface ServerStatus {
  name: string;
  connected: boolean;
  error?: string;
  tools: string[];
  hidden: string[];
}

type TransportFactory = (name: string, server: ServerConfig) => Transport;

/**
 * Connects to the MCP servers in mcp.yaml once for the whole process and keeps the catalogue of
 * exposed tools. Server-initiated sampling and elicitation are not offered (no client capabilities).
 */
export class McpHost {
  private readonly clients = new Map<string, Client>();
  private readonly status = new Map<string, ServerStatus>();
  private catalogue: CatalogueTool[] = [];
  private readonly cache = new Map<string, { at: number; result: ToolCallResult }>();

  constructor(
    readonly config: McpConfig,
    private readonly log: Logger,
    private readonly env: Record<string, string | undefined> = process.env,
    /** For tests: e.g. in-memory transports. */
    private readonly makeTransport?: TransportFactory,
  ) {}

  get tools(): readonly CatalogueTool[] {
    return this.catalogue;
  }

  get servers(): ServerStatus[] {
    return [...this.status.values()];
  }

  /** Connect to every server; a server that fails is reported and its tools stay unavailable. */
  async connect(): Promise<void> {
    await Promise.all(Object.entries(this.config.servers).map(([name, server]) => this.connectServer(name, server)));
    await this.refreshTools();
  }

  private async connectServer(name: string, server: ServerConfig): Promise<void> {
    const status: ServerStatus = { name, connected: false, tools: [], hidden: [] };
    this.status.set(name, status);
    try {
      const client = new Client({ name: "ai-receptionist", version: "0.1.0" }, { capabilities: {} });
      const transport = this.makeTransport?.(name, server) ?? this.transportFor(server);
      await client.connect(transport, { timeout: server.timeout_ms });
      client.onclose = () => {
        status.connected = false;
        this.log.warn({ server: name }, "MCP server disconnected");
      };
      this.clients.set(name, client);
      status.connected = true;
      this.log.info({ server: name }, "MCP server connected");
    } catch (err) {
      status.error = (err as Error).message;
      this.log.error({ server: name, err }, "could not connect to MCP server");
    }
  }

  private transportFor(server: ServerConfig): Transport {
    if (server.transport === "stdio") {
      const env: Record<string, string> = { ...getDefaultEnvironment() };
      for (const [k, v] of Object.entries(server.env)) env[k] = expandEnv(v, this.env);
      return new StdioClientTransport({
        command: server.command!,
        args: server.args,
        cwd: resolve(this.config.baseDir, server.cwd ?? "."),
        env,
        stderr: "pipe",
      });
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(server.headers)) headers[k] = expandEnv(v, this.env);
    if (server.auth.startsWith("bearer_env:")) headers.Authorization = `Bearer ${expandEnv(`\${${server.auth.slice(11)}}`, this.env)}`;
    return new StreamableHTTPClientTransport(new URL(server.url!), { requestInit: { headers } });
  }

  /** Lists each connected server's tools and keeps those mcp.yaml exposes. */
  async refreshTools(): Promise<void> {
    const catalogue: CatalogueTool[] = [];
    for (const [name, client] of this.clients) {
      const server = this.config.servers[name]!;
      const status = this.status.get(name)!;
      status.tools = [];
      status.hidden = [];
      try {
        const { tools } = await client.listTools(undefined, { timeout: server.timeout_ms });
        for (const tool of tools) {
          const rule = ruleFor(server, tool.name);
          if (rule.policy === "deny") {
            status.hidden.push(tool.name);
            continue;
          }
          const exposed = rule.alias ?? `${name}__${tool.name}`.slice(0, 64);
          status.tools.push(exposed);
          catalogue.push({
            name: exposed,
            server: name,
            tool: tool.name,
            // The server's own description and annotations are untrusted hints; the business's text wins.
            description: rule.description ?? tool.description ?? tool.name,
            inputSchema: tool.inputSchema as Record<string, unknown>,
            rule,
            write: isWrite(rule),
          });
        }
        for (const listed of Object.keys(server.tools)) {
          if (listed !== "*" && !tools.some((t) => t.name === listed)) {
            this.log.warn({ server: name, tool: listed }, "mcp.yaml lists a tool the server does not have");
          }
        }
      } catch (err) {
        status.error = (err as Error).message;
        this.log.error({ server: name, err }, "could not list MCP tools");
      }
    }
    const names = new Set<string>();
    for (const t of catalogue) {
      if (names.has(t.name)) throw new Error(`Two MCP tools are exposed as "${t.name}"; give one a different alias in mcp.yaml`);
      names.add(t.name);
    }
    this.catalogue = catalogue;
  }

  /**
   * Calls a tool with a timeout. Never retries. Read results with cache_ttl are reused, but only
   * within the same conversation: one caller never gets a result fetched for another.
   * The conversation and caller go to the server in `_meta`, so it can scope what it returns.
   */
  async call(tool: CatalogueTool, args: Record<string, unknown>, options: CallOptions = {}): Promise<ToolCallResult> {
    const ttl = tool.rule.cache_ttl;
    const cacheKey = options.cacheKey && options.context ? `${options.context.conversationId}|${options.cacheKey}` : undefined;
    if (cacheKey && ttl && !tool.write) {
      const hit = this.cache.get(cacheKey);
      if (hit && Date.now() - hit.at < ttl * 1000) return hit.result;
    }
    const client = this.clients.get(tool.server);
    if (!client) throw new Error(`MCP server "${tool.server}" is not connected`);
    const timeout = tool.rule.timeout_ms ?? this.config.servers[tool.server]!.timeout_ms;
    const raw = (await client.callTool(
      { name: tool.tool, arguments: args, ...(options.context ? { _meta: callMeta(options.context) } : {}) },
      undefined,
      { timeout },
    )) as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: unknown;
    };
    const text = (raw.content ?? [])
      .map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type} content]`))
      .join("\n")
      .trim();
    const result: ToolCallResult = { isError: Boolean(raw.isError), text, structured: raw.structuredContent };
    if (cacheKey && ttl && !tool.write && !result.isError) this.cache.set(cacheKey, { at: Date.now(), result });
    return result;
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close().catch(() => undefined)));
    this.clients.clear();
  }
}

/** Who a tool call is for. Every conversation has its own; nothing is shared between them. */
export interface CallContext {
  conversationId: string;
  workspaceId: string;
  channel: string;
  /** The same person across calls: a phone number on the phone, a browser id on the web. */
  callerId?: string;
  /** Whether the channel vouches for callerId (a phone network does; a browser id can be made up). */
  callerVerified: boolean;
}

export interface CallOptions {
  cacheKey?: string;
  context?: CallContext;
}

/** What an MCP server sees in `_meta` of every tool call. Never a substitute for authentication. */
export function callMeta(c: CallContext): Record<string, unknown> {
  return {
    "receptionist/conversation_id": c.conversationId,
    "receptionist/workspace_id": c.workspaceId,
    "receptionist/channel": c.channel,
    ...(c.callerId ? { "receptionist/caller_id": c.callerId } : {}),
    "receptionist/caller_verified": c.callerVerified,
  };
}
