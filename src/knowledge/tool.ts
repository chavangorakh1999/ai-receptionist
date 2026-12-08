import type { LocalTool } from "../mcp/toolset.js";
import { KnowledgeBase } from "./index.js";

/** Lets the model search the business's documents itself, in English, whatever language the caller speaks. */
export function searchKnowledgeTool(knowledge: KnowledgeBase): LocalTool {
  return {
    name: "search_knowledge",
    description:
      "Search the business's documents (services, prices, policies, FAQs). Use a short query in English with the key words, e.g. \"root canal price\" or \"parking\".",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", minLength: 2, description: "Key words in English" } },
      required: ["query"],
      additionalProperties: false,
    },
    async run(args) {
      const found = knowledge.search(String(args.query ?? ""), 4);
      return {
        isError: false,
        text: found.length ? KnowledgeBase.format(found) : "Nothing in the documents matches. Don't guess; offer to take a message.",
      };
    },
  };
}
