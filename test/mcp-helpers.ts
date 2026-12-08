import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDemoCalendar } from "../examples/demo-calendar/calendar.js";
import { parseMcpConfig } from "../src/mcp/config.js";
import { McpHost } from "../src/mcp/host.js";
import { silentLogger } from "./helpers.js";

/** Wednesday 10 December 2026, 9:00 in India: the clinic opens at 10. */
export const NOW = new Date("2026-12-10T03:30:00Z");

export const TOOLS_YAML = {
  servers: {
    calendar: {
      transport: "stdio",
      command: "unused-in-tests",
      tools: {
        find_slots: { policy: "auto", alias: "check_availability", cache_ttl: 30 },
        find_bookings: { policy: "auto" },
        create_booking: {
          policy: "confirm",
          alias: "book_appointment",
          confirm: {
            en: "So that's a {service} on {date} at {time} for {name}, number {phone}. Shall I book it?",
            hi: "तो {name} जी, {date} को {time} {service}। बुक कर दूँ?",
          },
        },
        "*": { policy: "deny" },
      },
    },
  },
};

/** The demo calendar connected over an in-memory MCP transport, behind a real McpHost. */
export async function demoHost(yaml: object = TOOLS_YAML) {
  const calendar = createDemoCalendar({ now: () => NOW });
  const host = new McpHost(parseMcpConfig(yaml), silentLogger, {}, () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    void calendar.server.connect(server);
    return client;
  });
  await host.connect();
  return { host, calendar };
}
