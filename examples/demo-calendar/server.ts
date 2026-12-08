import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createDemoCalendar } from "./calendar.js";

// Run by the receptionist over stdio (see mcp.yaml). Logs go to stderr; stdout carries MCP messages.
const { server } = createDemoCalendar({ timezone: process.env.DEMO_TIMEZONE || "Asia/Kolkata" });
await server.connect(new StdioServerTransport());
console.error("demo-calendar MCP server ready");
