import "dotenv/config";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import Fastify from "fastify";
import { loadBusinessConfig } from "./config/business.js";
import { businessPaths } from "./config/paths.js";
import { loadKnowledge } from "./knowledge/index.js";
import { searchKnowledgeTool } from "./knowledge/tool.js";
import { loadMcpConfig } from "./mcp/config.js";
import { ToolGate } from "./mcp/gate.js";
import { McpHost } from "./mcp/host.js";
import { ToolSet } from "./mcp/toolset.js";
import { ConfigError, createProviders } from "./plugins/registry.js";
import { callerNotes } from "./agent/caller-context.js";
import { callerFor } from "./identity/phone.js";
import { identifyCallerTool } from "./identity/tool.js";
import type { CallContext } from "./mcp/host.js";
import { ConversationStore } from "./store/index.js";
import { enabledChannels, registerMessagingRoutes } from "./messaging/http.js";
import { InboxError, MessagingService } from "./messaging/service.js";
import { VoiceSession, type ClientMessage, type Logger, type Transport } from "./voice/session.js";
import type { LocalTool } from "./mcp/toolset.js";
import { TwilioApi, WhatsAppApi } from "./telephony/providers-api.js";
import { registerPhoneRoutes } from "./telephony/routes.js";
import { WhatsAppCalls } from "./telephony/whatsapp-call.js";
import { askStaffTool } from "./inbox/ask-staff.js";
import { registerInboxRoutes } from "./inbox/routes.js";
import { privateLogOptions, showConversationText } from "./log-privacy.js";
import type { TextChannel } from "./config/prompt-text.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3000);
const paths = businessPaths(root);
const { config: configPath, mcp: mcpPath, knowledge: knowledgeDir } = paths;
/** Knowledge up to this many characters goes into the prompt whole; more is searched. */
const knowledgeInlineChars = Number(process.env.KNOWLEDGE_INLINE_CHARS ?? 12000);

/** Set once the logger exists; Bedrock Guardrail blocks are logged through it. */
let onGuardrail: () => void = () => {};

function startupCheck() {
  try {
    const config = loadBusinessConfig(configPath);
    const providers = createProviders(process.env, { onGuardrail: () => onGuardrail() });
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
    ...privateLogOptions({ showText: showConversationText(process.env, Boolean(process.stdout.isTTY)) }),
  },
});

onGuardrail = () => app.log.warn("Bedrock guardrail blocked a reply; its blocked message was used instead");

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

// The knowledge folder is read at start-up; restart after changing it.
const knowledge = loadKnowledge(knowledgeDir);
const knowledgeInline = Boolean(knowledge && knowledge.size <= knowledgeInlineChars);
const localTools = knowledge && !knowledgeInline ? [searchKnowledgeTool(knowledge)] : [];

// Every call is saved: embedded Postgres in ./data by default, a Postgres server with DATABASE_URL,
// nothing with STORE=none.
const store =
  process.env.STORE === "none"
    ? undefined
    : await ConversationStore.open({ databaseUrl: process.env.DATABASE_URL, dataDir: process.env.DATA_DIR ?? join(root, "data", "pglite") });

const defaultCountryCode = process.env.DEFAULT_COUNTRY_CODE ?? "91";
const localOnly = ["127.0.0.1", "localhost", "::1"].includes(host);

app.get("/health", async () => ({ ok: true, mcp: mcpHost?.servers.map((s) => ({ name: s.name, connected: s.connected, tools: s.tools })) }));

function guardrailSummary(config: typeof initialConfig): string {
  const g = config.guardrails;
  const parts = [
    g.self_harm.enabled && "self-harm",
    g.emergency.length && `${g.emergency.length} emergency rule${g.emergency.length > 1 ? "s" : ""}`,
    g.abuse.enabled && `abuse (ends at ${g.abuse.max_strikes})`,
    g.never_say.length && `${g.never_say.length} never-say rule${g.never_say.length > 1 ? "s" : ""}`,
    g.check_prices && "price check",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "off";
}

/** Reload the business config on each call so edits apply without a restart. */
function currentConfig(log: { warn(o: object, m?: string): void }) {
  try {
    return loadBusinessConfig(configPath);
  } catch (err) {
    log.warn({ err }, "business.yaml is invalid; using the last good version");
    return initialConfig;
  }
}

/**
 * The voice session for one call, from the browser or a phone. Each call is its own conversation:
 * own id, history, tool gate (confirmations, limits, cache) and saved record. The caller id ties
 * calls and messages from one number together (several people can share it: they are told apart
 * with identify_caller).
 */
function createVoiceSession(options: { transport: Transport; context: CallContext; extraTools?: LocalTool[]; log: Logger }): VoiceSession {
  const { context, log } = options;
  const config = currentConfig(log);
  const local = [
    ...localTools,
    ...(options.extraTools ?? []),
    ...(store && context.callerId ? [identifyCallerTool(store, { ...context, callerId: context.callerId })] : []),
    ...(store ? [askStaffTool(store, context)] : []),
  ];
  const recorder = store?.recorder(
    {
      id: context.conversationId,
      workspaceId: context.workspaceId,
      callerId: context.callerId,
      channel: context.channel,
      business: config.business.name,
      startedAt: new Date(),
      providers: { stt: initialProviders.stt.id, llm: initialProviders.llm.id, tts: initialProviders.tts.id },
    },
    (err) => log.warn({ err }, "could not save the conversation"),
  );
  return new VoiceSession({
    config,
    providers: initialProviders,
    logger: log,
    // Guardrail flags land in the staff inbox once the conversation's row exists.
    onFlag: store
      ? (reason) =>
          void recorder
            ?.flush()
            .then(() => store.setHandoff(context.conversationId, "requested", reason))
            .catch((err: unknown) => log.warn({ err }, "could not flag the conversation"))
      : undefined,
    tools: mcpHost?.tools.length || local.length ? new ToolGate(new ToolSet(mcpHost, local), Date.now, context) : undefined,
    knowledge: knowledge ? { base: knowledge, inline: knowledgeInline } : undefined,
    recorder,
    caller:
      store && context.callerId
        ? {
            verified: context.callerVerified,
            recap: async () => {
              const [members, calls] = await Promise.all([
                store.members(context.callerId!, context.workspaceId),
                store.callerHistory(context.callerId!, { workspaceId: context.workspaceId, excludeId: context.conversationId, limit: 4 }),
              ]);
              return callerNotes(members, calls, config.business.timezone);
            },
          }
        : undefined,
    callerNumber: context.callerVerified && context.callerId?.startsWith("phone:") ? context.callerId.slice(6) : undefined,
    transport: options.transport,
  });
}

app.get("/voice", { websocket: true }, (socket, req) => {
  // The test page calls with the browser's own id, or as a phone number typed on the page: trusted
  // only while the server is reachable from this machine alone, since anyone could type any number.
  const query = req.query as { caller?: string; phone?: string };
  const context: CallContext = {
    conversationId: randomUUID(),
    workspaceId: "default",
    channel: "web",
    ...callerFor("web", { phone: query.phone, browserId: query.caller }, { defaultCountryCode, trustPhone: localOnly }),
  };
  const log = req.log.child({ conversation: context.conversationId, caller: context.callerId });
  const session = createVoiceSession({
    context,
    log,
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

// Real phone calls through Twilio: the number's voice webhook answers with a media stream to here.
await registerPhoneRoutes(app, {
  env: process.env,
  log: app.log,
  deps: (env) => ({
    config: () => currentConfig(app.log),
    log: app.log,
    ttsSampleRate: initialProviders.tts.sampleRate,
    authToken: env.TWILIO_AUTH_TOKEN!,
    defaultCountryCode,
    createSession: createVoiceSession,
    twilio: env.TWILIO_ACCOUNT_SID ? new TwilioApi(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN!) : undefined,
    whatsapp:
      env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_ACCESS_TOKEN
        ? new WhatsAppApi(env.WHATSAPP_PHONE_NUMBER_ID, env.WHATSAPP_ACCESS_TOKEN, env.WHATSAPP_API_VERSION)
        : undefined,
  }),
});

// Text channels: WhatsApp, SMS and the messages API, each switched on by its keys in .env.
let lastGoodConfig = initialConfig;
const messaging = new MessagingService({
  config: () => {
    try {
      lastGoodConfig = loadBusinessConfig(configPath);
    } catch (err) {
      app.log.warn({ err }, "business.yaml is invalid; using the last good version");
    }
    return lastGoodConfig;
  },
  llm: initialProviders.llm,
  log: app.log,
  store,
  mcpHost,
  localTools,
  knowledge: knowledge ? { base: knowledge, inline: knowledgeInline } : undefined,
  defaultCountryCode,
  deliver: staffDelivery(process.env),
});
// WhatsApp voice calls: free for the caller and the business when the customer calls. Same webhook as WhatsApp messages.
const env = process.env;
const whatsappCalls =
  env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_APP_SECRET && env.WHATSAPP_VERIFY_TOKEN && env.WHATSAPP_CALLS !== "off"
    ? (() => {
        const api = new WhatsAppApi(env.WHATSAPP_PHONE_NUMBER_ID, env.WHATSAPP_ACCESS_TOKEN, env.WHATSAPP_API_VERSION);
        return new WhatsAppCalls({
          config: () => currentConfig(app.log),
          log: app.log,
          ttsSampleRate: initialProviders.tts.sampleRate,
          defaultCountryCode,
          createSession: createVoiceSession,
          callAction: (id, action, sdp) => api.callAction(id, action, sdp),
          sendText: (to, text) => api.sendText(to, text),
          sendTemplate: (to, name, language) => api.sendTemplate(to, name, language),
          maxCalls: Number(env.WHATSAPP_MAX_CALLS ?? 10),
          iceServers: env.WEBRTC_STUN_URL ? [{ urls: env.WEBRTC_STUN_URL }] : undefined,
          portRange: parsePortRange(env.WEBRTC_PORT_RANGE),
          publicIp: env.WEBRTC_PUBLIC_IP || undefined,
        });
      })()
    : undefined;
await registerMessagingRoutes(app, messaging, { env: process.env, log: app.log, onWhatsAppCall: whatsappCalls && ((event) => whatsappCalls.handle(event)) });
const sweeper = setInterval(() => void messaging.sweep(), 60000);
// RETENTION_DAYS: saved conversations older than this are deleted, at startup and then daily.
const retentionDays = Number(process.env.RETENTION_DAYS ?? 0);
const purge = async () => {
  if (!store || !(retentionDays > 0)) return;
  try {
    const removed = await store.purge(retentionDays);
    if (removed.conversations || removed.members) app.log.info({ ...removed, days: retentionDays }, "retention: old conversations deleted");
  } catch (err) {
    app.log.warn({ err }, "retention: could not delete old conversations");
  }
};
await purge();
const purger = setInterval(() => void purge(), 24 * 3600 * 1000);
purger.unref();
app.addHook("onClose", async () => {
  clearInterval(sweeper);
  clearInterval(purger);
  await whatsappCalls?.close();
  await messaging.close(); // saves open conversations, so the store closes after it
  await store?.close();
});
// The staff inbox at /inbox, when INBOX_PASSWORD is set (and conversations are saved).
const inboxPassword = process.env.INBOX_PASSWORD ?? "";
if (inboxPassword && inboxPassword.length < 12) app.log.warn("staff inbox is off: INBOX_PASSWORD must be at least 12 characters");
const inboxOn = Boolean(store && inboxPassword.length >= 12);
if (store && inboxOn) {
  await registerInboxRoutes(app, {
    store,
    messaging,
    password: inboxPassword,
    log: app.log,
    secureCookie: process.env.PUBLIC_URL?.startsWith("https://"),
  });
}
const channels = enabledChannels(process.env);

await app.listen({ host, port });
console.log(
  `\n  Receptionist for ${initialConfig.business.name} is ready.\n` +
    `  Open http://${host === "0.0.0.0" ? "localhost" : host}:${port} and click "Start call".\n` +
    `  Business folder: ${paths.dir}\n` +
    `  Providers: ${initialProviders.stt.id}, ${initialProviders.llm.id}, ${initialProviders.tts.id}\n` +
    `  Knowledge: ${knowledge ? `${knowledge.sources.length} file(s), ${knowledge.chunks.length} parts, ${knowledgeInline ? "included in the prompt" : "searched per turn"}` : "none (no knowledge folder)"}\n` +
    `  Calls saved to: ${store ? (store.kind === "postgres" ? "Postgres (DATABASE_URL)" : "embedded Postgres in data/ (npm run calls to list)") : "nowhere (STORE=none)"}\n` +
    `  Messages: ${channels.length ? channels.join(", ") : "off (see docs/integrations.md)"}\n` +
    `  Staff inbox: ${inboxOn ? `http://${host === "0.0.0.0" ? "localhost" : host}:${port}/inbox` : store ? "off (set INBOX_PASSWORD, 12+ characters)" : "off (needs saved conversations)"}\n` +
    `  Guardrails: ${guardrailSummary(initialConfig)}${process.env.BEDROCK_GUARDRAIL_ID ? `, Bedrock Guardrail ${process.env.BEDROCK_GUARDRAIL_ID}` : ""}\n` +
    `  Privacy: ${retentionDays > 0 ? `conversations kept ${retentionDays} days` : "conversations kept until deleted (set RETENTION_DAYS)"}, conversation text in logs ${showConversationText(process.env, Boolean(process.stdout.isTTY)) ? "on" : "off"}\n` +
    `  Tools: ${mcpHost ? mcpHost.tools.map((t) => `${t.name} (${t.rule.policy})`).join(", ") || "none connected" : "none (no mcp.yaml)"}\n`,
);

// Ctrl+C or a platform stop: finish saving conversations, close tools and the database, then exit.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    const force = setTimeout(() => process.exit(1), 10000);
    void app.close().finally(() => {
      clearTimeout(force);
      process.exit(0);
    });
  });
}

/** "40000-40100" → [40000, 40100]. */
function parsePortRange(value: string | undefined): [number, number] | undefined {
  const m = /^(\d+)\s*-\s*(\d+)$/.exec(value?.trim() ?? "");
  if (!m) return undefined;
  const [lo, hi] = [Number(m[1]), Number(m[2])];
  return lo > 0 && hi >= lo && hi < 65536 ? [lo, hi] : undefined;
}

/**
 * How staff replies from the inbox reach customers: WhatsApp through Meta's Cloud API (or Twilio),
 * SMS through Twilio, chat through your MESSAGES_WEBHOOK_URL. A channel without one can't be replied on.
 */
function staffDelivery(env: NodeJS.ProcessEnv): ((channel: TextChannel, to: string, text: string) => Promise<void>) | undefined {
  const cloud =
    env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_ACCESS_TOKEN ? new WhatsAppApi(env.WHATSAPP_PHONE_NUMBER_ID, env.WHATSAPP_ACCESS_TOKEN, env.WHATSAPP_API_VERSION) : undefined;
  const twilio = env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN ? new TwilioApi(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN) : undefined;
  if (!cloud && !twilio && !env.MESSAGES_WEBHOOK_URL) return undefined;
  return async (channel, to, text) => {
    if (channel === "whatsapp") {
      if (cloud) return cloud.sendText(to.replace(/^\+/, ""), text);
      if (twilio && env.TWILIO_WHATSAPP_NUMBER) return twilio.sendSms(`whatsapp:${to.startsWith("+") ? to : `+${to}`}`, `whatsapp:${env.TWILIO_WHATSAPP_NUMBER}`, text);
      throw new InboxError("WhatsApp replies need the WhatsApp Cloud API keys, or TWILIO_ACCOUNT_SID and TWILIO_WHATSAPP_NUMBER.");
    }
    if (channel === "sms") {
      if (twilio && env.TWILIO_PHONE_NUMBER) return twilio.sendSms(to, env.TWILIO_PHONE_NUMBER, text);
      throw new InboxError("SMS replies need TWILIO_ACCOUNT_SID and TWILIO_PHONE_NUMBER.");
    }
    if (!env.MESSAGES_WEBHOOK_URL) throw new InboxError("Chat replies need MESSAGES_WEBHOOK_URL, where your chat receives staff messages.");
    const res = await fetch(env.MESSAGES_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...(env.MESSAGES_API_KEY ? { authorization: `Bearer ${env.MESSAGES_API_KEY}` } : {}) },
      body: JSON.stringify({ to, text, from: "staff" }),
    });
    if (!res.ok) throw new Error(`MESSAGES_WEBHOOK_URL answered ${res.status}`);
  };
}
