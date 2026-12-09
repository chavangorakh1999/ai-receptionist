import { McpConfigSchema } from "./config.js";
import type { ToolBackend } from "./gate.js";
import type { CatalogueTool, McpHost, ToolCallResult, CallOptions } from "./host.js";

/** A tool the receptionist provides itself (e.g. knowledge search), offered alongside MCP tools. */
export interface LocalTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>): Promise<ToolCallResult>;
  /** No "let me check" before it runs (e.g. noting the caller's name). */
  quiet?: boolean;
  /** Housekeeping, not a capability: doesn't tell the agent it can act for the caller. */
  bookkeeping?: boolean;
}

const DEFAULT_LIMITS = McpConfigSchema.parse({}).limits;

/** MCP tools and built-in tools as one catalogue, all behind the same policy engine. */
export class ToolSet implements ToolBackend {
  private readonly local: Map<string, LocalTool>;
  private readonly localCatalogue: CatalogueTool[];

  constructor(
    private readonly host?: McpHost,
    local: LocalTool[] = [],
  ) {
    this.local = new Map(local.map((t) => [t.name, t]));
    this.localCatalogue = local.map((t) => ({
      name: t.name,
      server: "builtin",
      tool: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      rule: { policy: "auto", ...(t.quiet ? { quiet: true } : {}), ...(t.bookkeeping ? { bookkeeping: true } : {}) },
      write: false,
    }));
  }

  get tools(): readonly CatalogueTool[] {
    return [...(this.host?.tools ?? []), ...this.localCatalogue];
  }

  get config() {
    return { limits: this.host?.config.limits ?? DEFAULT_LIMITS };
  }

  call(tool: CatalogueTool, args: Record<string, unknown>, options?: CallOptions): Promise<ToolCallResult> {
    if (tool.server === "builtin") {
      const local = this.local.get(tool.tool);
      if (!local) throw new Error(`Unknown built-in tool ${tool.tool}`);
      return local.run(args);
    }
    if (!this.host) throw new Error("No MCP servers are configured");
    return this.host.call(tool, args, options);
  }
}
