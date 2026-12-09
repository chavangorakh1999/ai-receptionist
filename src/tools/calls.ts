import "dotenv/config";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { phoneCallerId } from "../identity/phone.js";
import { ConversationStore, type ConversationDetail } from "../store/index.js";

/**
 * npm run calls            → the 20 most recent calls
 * npm run calls -- 50      → the 50 most recent
 * npm run calls -- <id>    → one call's transcript (the first characters of the id are enough)
 * npm run calls -- --caller <caller id>  → one caller's calls
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const callerFlag = process.argv.indexOf("--caller");
const caller = callerFlag >= 0 ? process.argv[callerFlag + 1] : undefined;
const arg = callerFlag >= 0 ? undefined : process.argv[2];
const callerId = caller && !caller.includes(":") ? phoneCallerId(caller) : caller; // a bare number works too

const store = await ConversationStore.open({
  databaseUrl: process.env.DATABASE_URL,
  dataDir: process.env.DATA_DIR ?? join(root, "data", "pglite"),
});
try {
  if (!arg || /^\d+$/.test(arg)) {
    const calls = await store.list(arg ? Number(arg) : 20, { callerId });
    if (callerId) {
      const members = await store.members(callerId);
      console.log(
        members.length
          ? `People on ${callerId}: ${members.map((m) => `${m.name}${m.relation ? ` (${m.relation})` : ""}, ${m.calls} conversation(s)`).join("; ")}\n`
          : `No names recorded for ${callerId} yet.\n`,
      );
    }
    if (calls.length === 0) console.log("No calls saved yet. Make a call, then run this again.");
    for (const c of calls) {
      const duration = c.endedAt ? `${Math.round((c.endedAt.getTime() - c.startedAt.getTime()) / 1000)}s` : "open";
      const first = c.firstCallerMessage ? `"${truncate(c.firstCallerMessage, 50)}"` : "";
      console.log(
        `${c.id.slice(0, 8)}  ${(c.callerId ?? "-").slice(0, 19).padEnd(19)}  ${(c.memberName ?? "").slice(0, 12).padEnd(12)}  ${c.startedAt.toLocaleString()}  ${duration.padStart(5)}  ${String(c.messages).padStart(3)} msgs  ${(c.language ?? "").padEnd(2)}  ${(c.endReason ?? "").padEnd(21)}  ${first}`,
      );
    }
  } else {
    const call = await store.get(arg);
    if (!call) {
      console.error(`No call with id ${arg}.`);
      process.exitCode = 1;
    } else {
      printCall(call);
    }
  }
} finally {
  await store.close();
}

function printCall(c: ConversationDetail): void {
  console.log(`Call ${c.id}`);
  console.log(`  ${c.business}, ${c.channel}, started ${c.startedAt.toLocaleString()}${c.endedAt ? `, ended ${c.endedAt.toLocaleString()} (${c.endReason})` : ""}`);
  if (c.callerId) console.log(`  Caller: ${c.callerId}${c.memberName ? `, ${c.memberName}` : ""} (npm run calls -- --caller ${c.callerId})`);
  if (c.language) console.log(`  Language: ${c.language}`);
  console.log("");
  for (const m of c.transcript) {
    if (m.role === "user") console.log(`Caller: ${m.content}`);
    else if (m.role === "assistant") {
      for (const call of m.toolCalls ?? []) console.log(`  → ${call.name} ${JSON.stringify(call.input)}`);
      if (m.content) console.log(`Agent:  ${m.content}`);
    } else if (m.role === "tool") console.log(`  ← ${m.name}: ${truncate(m.content, 160)}`);
  }
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
