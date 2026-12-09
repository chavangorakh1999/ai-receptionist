/**
 * Phone numbers as caller ids. A call, a WhatsApp chat and an SMS from the same number are the same
 * contact, so all three map to one id: "phone:+<country code><number>".
 */
export function normalizePhone(raw: string, defaultCountryCode = "91"): string | undefined {
  const trimmed = raw.trim();
  // WhatsApp ids ("919876543210@s.whatsapp.net") and tel: links carry the number too.
  const cleaned = trimmed.replace(/^tel:/i, "").replace(/@.*$/, "");
  const plus = cleaned.startsWith("+") || cleaned.startsWith("00");
  let digits = cleaned.replace(/\D/g, "");
  if (cleaned.startsWith("00")) digits = digits.slice(2);
  if (!plus) {
    if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1); // trunk prefix: 09876543210
    if (digits.length === 10) digits = `${defaultCountryCode}${digits}`;
  }
  if (digits.length < 8 || digits.length > 15) return undefined; // E.164 allows at most 15 digits
  return `+${digits}`;
}

export function phoneCallerId(raw: string, defaultCountryCode?: string): string | undefined {
  const phone = normalizePhone(raw, defaultCountryCode);
  return phone ? `phone:${phone}` : undefined;
}

/** "phone:+919876543210" → "+91 98765 43210"-ish, for people reading logs; ids stay unformatted. */
export function displayCallerId(callerId: string): string {
  return callerId.startsWith("phone:") ? callerId.slice(6) : callerId;
}

export type Channel = "voice" | "whatsapp" | "sms" | "web";

/**
 * Who a new conversation is with. Calls and messages from one number get the same caller id, so a
 * WhatsApp chat sees the call before it and the other way round. The phone network and WhatsApp
 * vouch for the number; a browser vouches for nothing.
 */
export function callerFor(
  channel: Channel,
  from: { phone?: string; browserId?: string },
  options: { defaultCountryCode?: string; trustPhone?: boolean } = {},
): { callerId?: string; callerVerified: boolean } {
  const phone = from.phone ? phoneCallerId(from.phone, options.defaultCountryCode) : undefined;
  if (phone) return { callerId: phone, callerVerified: channel !== "web" || Boolean(options.trustPhone) };
  if (from.browserId && /^[A-Za-z0-9_-]{8,64}$/.test(from.browserId)) return { callerId: `web:${from.browserId}`, callerVerified: false };
  return { callerVerified: false };
}
