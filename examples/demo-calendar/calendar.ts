import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/**
 * A small clinic calendar for trying the receptionist's tools without any accounts.
 * Bookings live in memory for as long as the server process runs.
 */
export interface DemoCalendarOptions {
  timezone?: string;
  /** "HH:MM-HH:MM" per weekday (0 = Sunday); missing = closed. */
  hours?: Record<number, string>;
  slotMinutes?: number;
  services?: string[];
  /** For tests: a fixed "now". */
  now?: () => Date;
}

interface Booking {
  id: string;
  name: string;
  phone: string;
  service: string;
  date: string;
  time: string;
}

const DEFAULT_HOURS: Record<number, string> = { 1: "10:00-20:00", 2: "10:00-20:00", 3: "10:00-20:00", 4: "10:00-20:00", 5: "10:00-20:00", 6: "10:00-20:00" };

export function createDemoCalendar(options: DemoCalendarOptions = {}): { server: McpServer; bookings: Map<string, Booking> } {
  const timezone = options.timezone ?? "Asia/Kolkata";
  const hours = options.hours ?? DEFAULT_HOURS;
  const slotMinutes = options.slotMinutes ?? 30;
  const services = options.services ?? ["consultation", "cleaning", "filling", "root canal", "braces consultation"];
  const now = options.now ?? (() => new Date());
  const bookings = new Map<string, Booking>();
  let nextId = 1001;

  const today = () => now().toLocaleDateString("en-CA", { timeZone: timezone });
  const nowMinutes = () => {
    const [h, m] = now().toLocaleTimeString("en-GB", { timeZone: timezone, hour12: false }).split(":").map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  const weekday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();
  const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const toTime = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  // Some slots look taken so the calendar feels real; the same ones every run.
  const preBooked = (date: string, time: string) => [...`${date}${time}`].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 1000003, 7) % 5 < 2;
  const taken = (date: string, time: string) =>
    preBooked(date, time) || [...bookings.values()].some((b) => b.date === date && b.time === time);

  function freeSlots(date: string): string[] {
    const span = hours[weekday(date)];
    if (!span) return [];
    const [open, close] = span.split("-").map(toMin) as [number, number];
    const slots: string[] = [];
    for (let m = open; m + slotMinutes <= close; m += slotMinutes) {
      if (date === today() && m <= nowMinutes() + 30) continue; // too soon
      const t = toTime(m);
      if (!taken(date, t)) slots.push(t);
    }
    return slots;
  }

  const result = (data: unknown, isError = false) => ({
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data as Record<string, unknown>,
    isError,
  });
  const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("YYYY-MM-DD");
  const time = z.string().regex(/^\d{2}:\d{2}$/).describe("HH:MM, 24-hour");

  const server = new McpServer({ name: "demo-calendar", version: "0.1.0" });

  server.registerTool(
    "find_slots",
    {
      description: "Free appointment slots on a date (default: the next open day). Returns up to 8 times.",
      inputSchema: { date: date.optional() },
    },
    async ({ date: asked }) => {
      let day = asked ?? today();
      if (day < today()) return result({ error: "That date is in the past.", today: today() }, true);
      for (let i = 0; i < 14 && !asked && freeSlots(day).length === 0; i++) {
        day = new Date(Date.parse(`${day}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
      }
      const slots = freeSlots(day);
      return result({ date: day, open: Boolean(hours[weekday(day)]), free_slots: slots.slice(0, 8), more: Math.max(0, slots.length - 8) });
    },
  );

  server.registerTool(
    "create_booking",
    {
      description: "Book an appointment in a free slot.",
      inputSchema: {
        name: z.string().min(1).describe("Caller's name"),
        phone: z.string().regex(/^\+?[0-9 ]{10,15}$/).describe("Caller's mobile number"),
        service: z.enum(services as [string, ...string[]]),
        date,
        time,
      },
    },
    async (args) => {
      if (args.date < today()) return result({ error: "That date is in the past." }, true);
      if (!freeSlots(args.date).includes(args.time)) {
        return result({ error: "That slot is not free.", free_slots: freeSlots(args.date).slice(0, 5) }, true);
      }
      const booking: Booking = { id: `B${nextId++}`, ...args, phone: args.phone.replace(/\s/g, "") };
      bookings.set(booking.id, booking);
      return result({ booked: true, booking });
    },
  );

  server.registerTool(
    "find_bookings",
    {
      description: "Upcoming bookings for a phone number.",
      inputSchema: { phone: z.string().regex(/^\+?[0-9 ]{10,15}$/) },
    },
    async ({ phone }) => {
      const digits = phone.replace(/\s/g, "");
      const found = [...bookings.values()].filter((b) => b.phone === digits && b.date >= today());
      return result({ bookings: found });
    },
  );

  server.registerTool(
    "cancel_booking",
    {
      description: "Cancel a booking. The phone number must match the one it was booked with.",
      inputSchema: { booking_id: z.string(), phone: z.string().regex(/^\+?[0-9 ]{10,15}$/) },
    },
    async ({ booking_id, phone }) => {
      const booking = bookings.get(booking_id);
      if (!booking || booking.phone !== phone.replace(/\s/g, "")) {
        return result({ error: "No booking with that ID for this phone number." }, true);
      }
      bookings.delete(booking_id);
      return result({ cancelled: true, booking_id });
    },
  );

  return { server, bookings };
}
