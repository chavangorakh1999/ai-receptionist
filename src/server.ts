import "dotenv/config";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import Fastify from "fastify";
import { loadBusinessConfig } from "./config/business.js";
import { loadMcpConfig } from "./mcp/config.js";
import { ToolGate } from "./mcp/gate.js";
import { McpHost } from "./mcp/host.js";
import { ConfigError, createProviders } from "./plugins/registry.js";
import { VoiceSession, type ClientMessage } from "./voice/session.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3000);
const configPath = resolve(process.env.BUSINESS_CONFIG ?? join(root, "business.yaml"));
const mcpPath = resolve(process.env.MCP_CONFIG ?? join(root, "mcp.yaml"));

function startupCheck() {
  try {
    const config = loadBusinessConfig(configPath);
    const providers = createProviders();
    const mcp = loadMcpConfig(mcpPath);
    return { config, providers, mcp };
  } catch (err) {
    if (err instanceof ConfigError || err instanceof Error) {
      console.error(`\n✖ ${err.message}\n\nCopy .env.example to .env and fill it in, or run \`npm run mock\` to try it without keys.\n`);
      process.exit(1);
    }
    throw err;
  }
}

const { config: initialConfig, providers: initialProviders, mcp: mcpConfig } = startupCheck();

const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? "info",
    transport: process.stdout.isTTY ? { target: "pino-pretty", options: { ignore: "pid,hostname" } } : undefined,
  },
});

await app.register(fastifyWebsocket, { options: { maxPayload: 1 << 20 } });
await app.register(fastifyStatic, { root: join(root, "public") });

// MCP servers are connected once and shared by every call; each call gets its own policy engine.
const mcpHost = mcpConfig ? new McpHost(mcpConfig, app.log) : undefined;
if (mcpHost) {
  await mcpHost.connect();
  for (const s of mcpHost.servers) {
    if (s.connected) app.log.info({ server: s.name, tools: s.tools, hidden: s.hidden }, "MCP tools exposed");
  }
}
app.addHook("onClose", async () => mcpHost?.close());

app.get("/health", async () => ({ ok: true, mcp: mcpHost?.servers.map((s) => ({ name: s.name, connected: s.connected, tools: s.tools })) }));

app.get("/voice", { websocket: true }, (socket, req) => {
  // Reload the business config on each call so edits apply without a restart.
  let config = initialConfig;
  try {
    config = loadBusinessConfig(configPath);
  } catch (err) {
    req.log.warn({ err }, "business.yaml is invalid; using the last good version");
  }
  const log = req.log.child({ call: req.id });

  const session = new VoiceSession({
    config,
    providers: initialProviders,
    logger: log,
    tools: mcpHost ? new ToolGate(mcpHost) : undefined,
    transport: {
      sendJson: (msg) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(msg)),
      sendAudio: (chunk) => socket.readyState === socket.OPEN && socket.send(chunk, { binary: true }),
      close: () => socket.close(1000, "call ended"),
    },
  });

  socket.on("message", (data, isBinary) => {
    if (isBinary) {
      session.handleAudio(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
      return;
    }
    try {
      session.handleMessage(JSON.parse(data.toString()) as ClientMessage);
    } catch (err) {
      log.warn({ err }, "bad client message");
    }
  });
  socket.on("close", () => void session.close("socket closed"));

  session.start().catch((err: Error) => {
    log.error({ err }, "could not start call");
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify({ type: "error", message: err.message }));
      socket.close(1011, "start failed");
    }
  });
});

await app.listen({ host, port });
console.log(
  `\n  Receptionist for ${initialConfig.business.name} is ready.\n` +
    `  Open http://${host === "0.0.0.0" ? "localhost" : host}:${port} and click "Start call".\n` +
    `  Providers: ${initialProviders.stt.id}, ${initialProviders.llm.id}, ${initialProviders.tts.id}\n` +
    `  Tools: ${mcpHost ? mcpHost.tools.map((t) => `${t.name} (${t.rule.policy})`).join(", ") || "none connected" : "none (no mcp.yaml)"}\n`,
);
