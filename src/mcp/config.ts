import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

/** One line for every language, or a version per language. */
const localizedText = z.union([z.string().min(1), z.record(z.string(), z.string().min(1))]);

/**
 * auto: run silently. auto_notify: run, then tell the caller. confirm: the server reads the details
 * back and the tool runs only after the caller says yes. deny: never exposed.
 */
export const ToolPolicy = z.enum(["auto", "auto_notify", "confirm", "deny"]);
export type ToolPolicy = z.infer<typeof ToolPolicy>;

const ToolRule = z.object({
  policy: ToolPolicy,
  /** Name the model sees, e.g. check_availability. Letters, digits, _ and - only. */
  alias: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
  /** Replaces the server's description with one written for this business. */
  description: z.string().optional(),
  /**
   * For policy: confirm. Read back to the caller before the tool runs. Placeholders: {arg},
   * {arg|date}, {arg|time}, {arg|digits} (for phone numbers).
   */
  confirm: localizedText.optional(),
  /** Reuse a result for this many seconds (read tools only). */
  cache_ttl: z.number().int().min(0).optional(),
  timeout_ms: z.number().int().min(100).optional(),
  /** Changes something (booking, cancellation). Writes are never retried and count toward limits. Default: true unless policy is auto. */
  write: z.boolean().optional(),
  /** Runs without the caller hearing "let me check" (bookkeeping, not a lookup). */
  quiet: z.boolean().optional(),
  /** Housekeeping (e.g. noting the caller's name), not something the agent does for the caller. */
  bookkeeping: z.boolean().optional(),
});
export type ToolRule = z.infer<typeof ToolRule>;

const Server = z
  .object({
    transport: z.enum(["stdio", "http"]),
    /** stdio: the program to start, e.g. npx. */
    command: z.string().optional(),
    args: z.array(z.string()).default([]),
    /** stdio: working directory, relative to mcp.yaml. */
    cwd: z.string().optional(),
    /** stdio: the only environment variables the server gets (plus PATH etc.). ${VAR} reads from .env. */
    env: z.record(z.string(), z.string()).default({}),
    /** http: the server's streamable HTTP endpoint. */
    url: z.string().url().optional(),
    /** http: extra headers. ${VAR} reads from .env. */
    headers: z.record(z.string(), z.string()).default({}),
    /** none, or bearer_env:VAR to send "Authorization: Bearer <value of VAR>". */
    auth: z.string().regex(/^(none|bearer_env:[A-Z0-9_]+)$/).default("none"),
    timeout_ms: z.number().int().min(100).default(8000),
    /** Tools to expose, by the server's tool name. "*" sets the rule for unlisted tools (deny by default). */
    tools: z.record(z.string(), ToolRule).default({}),
  })
  .refine((s) => (s.transport === "stdio" ? Boolean(s.command) : Boolean(s.url)), {
    message: "stdio servers need `command`, http servers need `url`",
  });
export type ServerConfig = z.infer<typeof Server>;

export const McpConfigSchema = z.object({
  servers: z.record(z.string().regex(/^[a-zA-Z0-9_-]+$/), Server).default({}),
  limits: z
    .object({
      /** Model ↔ tool round trips per caller turn. */
      max_rounds_per_turn: z.number().int().min(1).default(3),
      /** Tool calls per call (conversation). */
      max_calls_per_conversation: z.number().int().min(1).default(20),
      /** Write tool executions per call. */
      max_writes_per_conversation: z.number().int().min(0).default(3),
      /** How long a read-back confirmation stays valid. */
      confirm_ttl_seconds: z.number().int().min(10).default(120),
    })
    .default({ max_rounds_per_turn: 3, max_calls_per_conversation: 20, max_writes_per_conversation: 3, confirm_ttl_seconds: 120 }),
});
export type McpConfig = z.infer<typeof McpConfigSchema> & { baseDir: string };

/** Replaces ${VAR} with values from the environment; a missing variable is an error, not an empty string. */
export function expandEnv(value: string, env: Record<string, string | undefined>): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => {
    const v = env[name];
    if (v === undefined || v === "") throw new Error(`mcp.yaml uses \${${name}} but ${name} is not set in .env`);
    return v;
  });
}

export function parseMcpConfig(raw: unknown, baseDir = process.cwd()): McpConfig {
  const result = McpConfigSchema.safeParse(raw ?? {});
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`mcp.yaml is invalid:\n${issues}`);
  }
  return { ...result.data, baseDir };
}

/** Loads mcp.yaml if it exists; no file means no tools. */
export function loadMcpConfig(path: string): McpConfig | undefined {
  const full = resolve(path);
  if (!existsSync(full)) return undefined;
  return parseMcpConfig(parse(readFileSync(full, "utf8")), dirname(full));
}

/** The rule for a server's tool: its own entry, else "*", else deny. */
export function ruleFor(server: ServerConfig, tool: string): ToolRule {
  return server.tools[tool] ?? server.tools["*"] ?? { policy: "deny" };
}

export function isWrite(rule: ToolRule): boolean {
  return rule.write ?? rule.policy !== "auto";
}
