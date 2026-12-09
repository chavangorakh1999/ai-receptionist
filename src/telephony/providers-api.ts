/** Small REST clients for the provider actions a call needs: redirect a call, send an SMS or WhatsApp message. */

type Fetch = typeof fetch;

export class TwilioApi {
  constructor(
    private readonly accountSid: string,
    private readonly authToken: string,
    private readonly doFetch: Fetch = fetch,
  ) {}

  /** Replaces what a live call is doing with new TwiML (used to transfer it). */
  async redirectCall(callSid: string, twiml: string): Promise<void> {
    await this.post(`Calls/${encodeURIComponent(callSid)}.json`, { Twiml: twiml });
  }

  async sendSms(to: string, from: string, body: string): Promise<void> {
    await this.post("Messages.json", { To: to, From: from, Body: body });
  }

  private async post(path: string, form: Record<string, string>): Promise<void> {
    const res = await this.doFetch(`https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/${path}`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${this.accountSid}:${this.authToken}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(form).toString(),
    });
    if (!res.ok) throw new Error(`Twilio ${path} failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
}

export class WhatsAppApi {
  constructor(
    private readonly phoneNumberId: string,
    private readonly accessToken: string,
    private readonly version = "v23.0",
    private readonly doFetch: Fetch = fetch,
  ) {}

  /** A reply inside WhatsApp's 24-hour customer service window. */
  sendText(to: string, text: string): Promise<void> {
    return this.send({ to, type: "text", text: { body: text.slice(0, 4096) } });
  }

  /** A message the business starts (outside the 24-hour window): needs an approved template. */
  sendTemplate(to: string, name: string, language: string): Promise<void> {
    return this.send({ to, type: "template", template: { name, language: { code: language } } });
  }

  /** Answers or ends a WhatsApp call (Cloud API Calling): pre_accept and accept carry our SDP answer. */
  async callAction(callId: string, action: "pre_accept" | "accept" | "reject" | "terminate", sdp?: string): Promise<void> {
    const body = { messaging_product: "whatsapp", call_id: callId, action, ...(sdp ? { session: { sdp_type: "answer", sdp } } : {}) };
    const res = await this.doFetch(`https://graph.facebook.com/${this.version}/${this.phoneNumberId}/calls`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`WhatsApp call ${action} failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  }

  private async send(message: object): Promise<void> {
    const res = await this.doFetch(`https://graph.facebook.com/${this.version}/${this.phoneNumberId}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", ...message }),
    });
    if (!res.ok) throw new Error(`WhatsApp send failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
}

export function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
