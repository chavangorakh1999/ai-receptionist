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
  /** "HH:MM-HH:MM" breaks every open day (default: lunch 13:30-14:30). */
  breaks?: string[];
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

/** Any way a number is written ("98765 43210", "+91-98765-43210", "०९८७६५४३२१०") as +<country><number>; India by default. */
export function normalizePhone(raw: string, countryCode = "91"): string | undefined {
  // Digits in any script (Devanagari, Bengali, …) become 0-9.
  const ascii = raw.replace(/\p{Nd}/gu, (d) => String(Number.parseInt(d, 10) || digitValue(d)));
  const plus = /^\s*(\+|00)/.test(ascii);
  let digits = ascii.replace(/\D/g, "");
  if (ascii.trim().startsWith("00")) digits = digits.slice(2);
  if (!plus) {
    if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
    if (digits.length === 10) digits = countryCode + digits;
  }
  return digits.length >= 11 && digits.length <= 15 ? `+${digits}` : undefined;
}

/** The numeric value of a Unicode decimal digit (parseInt only reads ASCII). */
function digitValue(d: string): number {
  const code = d.codePointAt(0)!;
  // Unicode decimal digits come in runs of ten starting at a code point ending in 0 (or 6 for some scripts).
  for (const zero of [0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66, 0x0660, 0x06f0, 0xff10]) {
    if (code >= zero && code < zero + 10) return code - zero;
  }
  return 0;
}

/** Says exactly what is wrong with a number, so the agent can fix it or ask for just that. */
function phoneProblem(raw: string): string {
  const n = raw.replace(/\p{Nd}/gu, "0").replace(/\D/g, "").length;
  return `"${raw}" is not a full mobile number: it has ${n} digit(s), and an Indian mobile number has 10 (or 12 with 91 in front). Send digits only, e.g. "9876543210". If the caller hasn't given all 10 digits, ask only for the number again.`;
}

export function createDemoCalendar(options: DemoCalendarOptions = {}): { server: McpServer; bookings: Map<string, Booking> } {
  const timezone = options.timezone ?? "Asia/Kolkata";
  const hours = options.hours ?? DEFAULT_HOURS;
  const slotMinutes = options.slotMinutes ?? 30;
  const breaks = (options.breaks ?? ["13:30-14:30"]).map((b) => b.split("-").map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5))) as [number, number]);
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
      if (breaks.some(([from, to]) => m < to && m + slotMinutes > from)) continue; // lunch
      const t = toTime(m);
      if (!taken(date, t)) slots.push(t);
    }
    return slots;
  }

  const dayName = (d: string) => {
    const diff = Math.round((Date.parse(`${d}T12:00:00Z`) - Date.parse(`${today()}T12:00:00Z`)) / 86400000);
    const label = new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
    return diff === 0 ? `today, ${label}` : diff === 1 ? `tomorrow, ${label}` : label;
  };
  /** Up to three times: the first free in the morning, the afternoon and the evening. */
  const spread = (slots: string[]) => {
    const parts = [slots.find((t) => toMin(t) < 720), slots.find((t) => toMin(t) >= 720 && toMin(t) < 960), slots.find((t) => toMin(t) >= 960)];
    const picked = parts.filter((t): t is string => Boolean(t));
    for (const t of slots) if (picked.length < 3 && !picked.includes(t)) picked.push(t);
    return picked.sort();
  };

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
      description: "Free appointment slots on a date (default: the next open day). Says which day it is, and suggests three times spread over the day.",
      inputSchema: { date: date.optional() },
    },
    async ({ date: asked }) => {
      let day = asked ?? today();
      if (day < today()) return result({ error: "That date is in the past.", today: today() }, true);
      for (let i = 0; i < 14 && !asked && freeSlots(day).length === 0; i++) {
        day = new Date(Date.parse(`${day}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
      }
      const slots = freeSlots(day);
      const moved = !asked && day !== today();
      return result({
        date: day,
        day: dayName(day),
        ...(moved ? { note: `No free times left today. These are for ${dayName(day)}.` } : {}),
        open: Boolean(hours[weekday(day)]),
        // A person offers two or three times, not the whole list.
        suggested: spread(slots),
        free_slots: slots,
      });
    },
  );

  const phone = z.string().min(1).max(40).describe("Caller's mobile number, digits only, e.g. 9876543210");

  server.registerTool(
    "create_booking",
    {
      description: "Book an appointment in a free slot.",
      inputSchema: {
        name: z.string().min(1).describe("Caller's name"),
        phone,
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
      const number = normalizePhone(args.phone);
      if (!number) return result({ error: phoneProblem(args.phone) }, true);
      const booking: Booking = { id: `B${nextId++}`, ...args, phone: number };
      bookings.set(booking.id, booking);
      return result({ booked: true, booking });
    },
  );

  server.registerTool(
    "find_bookings",
    {
      description: "Upcoming bookings for a phone number.",
      inputSchema: { phone },
    },
    async ({ phone }) => {
      const number = normalizePhone(phone);
      if (!number) return result({ error: phoneProblem(phone) }, true);
      const found = [...bookings.values()].filter((b) => b.phone === number && b.date >= today());
      return result({ bookings: found });
    },
  );

  server.registerTool(
    "cancel_booking",
    {
      description: "Cancel a booking. The phone number must match the one it was booked with.",
      inputSchema: { booking_id: z.string(), phone },
    },
    async ({ booking_id, phone }) => {
      const booking = bookings.get(booking_id);
      if (!booking || booking.phone !== normalizePhone(phone)) {
        return result({ error: "No booking with that ID for this phone number." }, true);
      }
      bookings.delete(booking_id);
      return result({ cancelled: true, booking_id });
    },
  );

  return { server, bookings };
}
