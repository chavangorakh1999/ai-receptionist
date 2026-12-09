import type { CallContext } from "../mcp/host.js";
import type { LocalTool } from "../mcp/toolset.js";
import type { ConversationStore } from "../store/index.js";

/**
 * Lets the agent ask for a person: the conversation is flagged in the staff inbox ("needs a
 * person") with the reason, and the agent carries on until someone takes over.
 */
export function askStaffTool(store: ConversationStore, context: CallContext, options: { onFlag?: (reason: string) => void } = {}): LocalTool {
  const voice = context.channel === "voice" || context.channel === "web";
  return {
    name: "ask_staff",
    quiet: true,
    bookkeeping: true,
    description: voice
      ? "Flag this call for a person at the business to follow up (they see it in the staff inbox and call back). Use it when the caller asks for a person and can't be transferred, has a complaint, or needs something you can't do. Then tell them someone from the team will call them back."
      : "Hand this conversation to a person at the business (they see it in the staff inbox and reply here). Use it when the customer asks for a person, has a complaint, or needs something you can't do. Then tell them someone from the team will reply here soon; keep helping with anything you can meanwhile.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", minLength: 1, maxLength: 200, description: "What they need, in a few words, for the staff member" },
      },
      required: ["reason"],
      additionalProperties: false,
    },
    async run(args) {
      const reason = String(args.reason ?? "").trim() || "asked for a person";
      await store.setHandoff(context.conversationId, "requested", reason);
      options.onFlag?.(reason);
      return {
        isError: false,
        text: JSON.stringify({
          status: "ok",
          note: voice
            ? "Flagged for the team. Tell the caller someone will call them back; don't promise a time unless your instructions give one."
            : "Flagged for the team. Tell them someone will reply here soon; don't promise a time unless your instructions give one.",
        }),
      };
    },
  };
}
