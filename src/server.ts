import "dotenv/config";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import Fastify from "fastify";
import { loadBusinessConfig } from "./config/business.js";
import { ConfigError, createProviders } from "./plugins/registry.js";
import { VoiceSession, type ClientMessage } from "./voice/session.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3000);
const configPath = resolve(process.env.BUSINESS_CONFIG ?? join(root, "business.yaml"));

function startupCheck() {
  try {
    const config = loadBusinessConfig(configPath);
    const providers = createProviders();
    return { config, providers };
  } catch (err) {
    if (err instanceof ConfigError || err instanceof Error) {
      console.error(`\n✖ ${err.message}\n\nCopy .env.example to .env and fill it in, or run \`npm run mock\` to try it without keys.\n`);
      process.exit(1);
    }
    throw err;
  }
}

const { config: initialConfig, providers: initialProviders } = startupCheck();

const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? "info",
    transport: process.stdout.isTTY ? { target: "pino-pretty", options: { ignore: "pid,hostname" } } : undefined,
  },
});

await app.register(fastifyWebsocket, { options: { maxPayload: 1 << 20 } });
await app.register(fastifyStatic, { root: join(root, "public") });

app.get("/health", async () => ({ ok: true }));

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
    `  Providers: ${initialProviders.stt.id}, ${initialProviders.llm.id}, ${initialProviders.tts.id}\n`,
);
