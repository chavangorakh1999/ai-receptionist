import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Everything about the business lives in one folder, business/:
 *   business.yaml   who you are and how calls should go (required)
 *   mcp.yaml        the tools the agent may use (optional: without it, the agent takes messages)
 *   knowledge/      documents the agent answers from (optional)
 * To run the receptionist for a different business, change what's in that folder.
 */
export function businessPaths(root: string, env: NodeJS.ProcessEnv = process.env) {
  const dir = join(root, "business");
  const own = join(dir, "business.yaml");
  let config = resolve(env.BUSINESS_CONFIG ?? own);
  // Older .env files point at ./business.yaml, which moved into business/.
  if (env.BUSINESS_CONFIG && !existsSync(config) && existsSync(own)) {
    console.warn(`BUSINESS_CONFIG=${env.BUSINESS_CONFIG} doesn't exist; using ${own}. Remove BUSINESS_CONFIG from .env.`);
    config = own;
  }
  return {
    dir,
    config,
    mcp: resolve(env.MCP_CONFIG ?? join(dir, "mcp.yaml")),
    knowledge: resolve(env.KNOWLEDGE_DIR ?? join(dir, "knowledge")),
  };
}
