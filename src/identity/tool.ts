import type { CallContext } from "../mcp/host.js";
import type { LocalTool } from "../mcp/toolset.js";
import type { ConversationStore } from "../store/index.js";

/**
 * Lets the agent record who it is speaking with. One number can be a whole family's, so the number
 * says which household is calling and this says which person.
 */
export function identifyCallerTool(store: ConversationStore, context: CallContext & { callerId: string }): LocalTool {
  return {
    name: "identify_caller",
    quiet: true,
    bookkeeping: true,
    description:
      "Record who you are speaking with, as soon as the caller tells you their name (several people, such as a family, can share one phone number). Call it again if it turns out to be someone else. Not for the name of someone they are booking for.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 80, description: "The caller's name as they said it" },
        relation: {
          type: "string",
          maxLength: 40,
          description: "Optional, if they said it: how they relate to others on this number, e.g. \"Rahul's mother\"",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    async run(args) {
      const { member, isNew } = await store.identifyMember(context.conversationId, context.callerId, String(args.name), {
        relation: typeof args.relation === "string" && args.relation.trim() ? args.relation.trim() : undefined,
        workspaceId: context.workspaceId,
      });
      return {
        isError: false,
        text: JSON.stringify({
          status: "ok",
          caller: member.name,
          ...(member.relation ? { relation: member.relation } : {}),
          known_before: !isNew,
          earlier_conversations: Math.max(0, member.calls - 1),
          note: isNew
            ? "New person on this number. Nothing from earlier calls is about them."
            : "From now on, only the earlier calls marked with this person's name are about them.",
        }),
      };
    },
  };
}
