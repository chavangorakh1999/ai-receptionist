# Connecting phone calls, WhatsApp and messages

One receptionist answers on every channel, with the same business folder, tools, knowledge and saved conversations. A phone number is the same contact everywhere: a WhatsApp chat sees the call before it, and the other way round (see [Callers](../README.md#callers-and-simultaneous-calls)).

| Channel | Status | How |
|---|---|---|
| Browser voice call | Ready | The test page at `/` |
| WhatsApp (Meta Cloud API) | Ready | [WhatsApp Cloud API](#whatsapp-cloud-api) |
| WhatsApp or SMS through Twilio | Ready | [Twilio](#twilio-sms-and-whatsapp) |
| Your website chat, app, or another provider | Ready | [Messages API](#messages-api) |
| WhatsApp voice calls (free when the customer calls) | Ready, untested on a live number | [WhatsApp calls](#whatsapp-calls) |
| Phone calls through Twilio | Ready | [Phone calls](#phone-calls) |

Each channel turns on when its settings are in `.env`; the start-up banner lists the ones that are on. Webhooks need the server reachable over HTTPS at a public address. For trying it on your laptop, a tunnel such as `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000` gives you one.

## How replies look on each channel

Voice replies are plain speech. Text replies follow the channel:

- **WhatsApp:** one to three short lines. Details people will want to look back at (a confirmed booking, an order, an address, prices, options) go on their own lines with the label in bold, like `*Date:* Fri, 11 Dec`. Lists use `- `.
- **SMS:** plain text, no symbols or emoji, short; details on their own lines (`Date: Fri, 11 Dec`).
- **Chat (messages API):** short lines, details on their own lines, `- ` lists, no other symbols.

Add your own rules per channel in `business/business.yaml`, on top of your general `instructions`:

```yaml
channels:
  whatsapp: |
    - After booking, always send: service, date, time, doctor, and our address with the Google Maps link.
    - Sign off confirmations with "See you soon!"
  sms: |
    - Keep it to one message. Never send prices by SMS.
  voice: |
    - Before hanging up after a booking, remind them to bring old X-rays.
```

Things that apply on every channel ("always ask for the patient's name", "never quote braces prices") belong in `instructions`.

A text conversation stays open while messages keep coming within `messages.session_minutes` (30 by default); after that, the next message starts a new conversation, with notes from the earlier ones. Bookings and other changes still need a "yes" in a later message, and that yes is accepted for up to 15 minutes. Voice notes and photos get `messages.unsupported_reply` for now.

## WhatsApp Cloud API

Meta's own API: a WhatsApp Business number answered by this server.

1. In [Meta for Developers](https://developers.facebook.com/), create an app of type **Business** and add the **WhatsApp** product. Follow Meta's [Cloud API get-started guide](https://developers.facebook.com/docs/whatsapp/cloud-api/get-started) to add and verify your business phone number.
2. Copy into `.env`:

   ```bash
   WHATSAPP_PHONE_NUMBER_ID=   # WhatsApp > API Setup > Phone number ID
   WHATSAPP_ACCESS_TOKEN=      # a permanent token from a System User with whatsapp_business_messaging
   WHATSAPP_APP_SECRET=        # App settings > Basic > App secret (to check webhook signatures)
   WHATSAPP_VERIFY_TOKEN=      # any random string you choose
   # WHATSAPP_API_VERSION=v23.0  # the Graph API version; check Meta's docs for the current one
   ```

3. Restart the server. It should list `WhatsApp Cloud API` under Messages.
4. In the app's **WhatsApp > Configuration**, set the webhook callback URL to `https://<your-server>/webhooks/whatsapp`, enter the same verify token, and subscribe to the **messages** field.
5. Send a WhatsApp message to the business number. `npm run calls` shows the conversation.

Every webhook is checked against your app secret, and Meta's repeat deliveries are answered only once. The agent replies within WhatsApp's 24-hour customer service window, which opens when the customer writes; messages you start yourself (reminders, follow-ups) need approved templates and aren't sent by this server yet.

## Twilio (SMS and WhatsApp)

1. In the [Twilio console](https://console.twilio.com/), get a number that can send SMS, or set up a WhatsApp sender (or the WhatsApp sandbox for testing).
2. Add to `.env`:

   ```bash
   TWILIO_AUTH_TOKEN=          # Account Info > Auth Token (to check webhook signatures)
   PUBLIC_URL=https://<your-server>   # exactly the address Twilio calls, no trailing slash
   ```

3. Restart. It should list `Twilio SMS and WhatsApp` under Messages.
4. In the number's (or WhatsApp sender's) messaging settings, set **A message comes in** to webhook `https://<your-server>/webhooks/twilio`, method `POST`.
5. Text the number.

Every request is checked against your auth token and `PUBLIC_URL`; if they don't match exactly (http vs https, a trailing slash, a different host), Twilio's messages are refused with 403. The reply goes back in the webhook response, on the channel the message came in on.

## Messages API

For your own website chat or app, or any messaging provider that isn't built in (Gupshup, Interakt, MSG91, Telegram…): forward each incoming message to the API and send back the reply.

```bash
MESSAGES_API_KEY=           # a long random string; every request must send it
```

```bash
curl -X POST https://<your-server>/api/messages \
  -H "Authorization: Bearer $MESSAGES_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"from": "+91 98765 43210", "channel": "whatsapp", "text": "Are you open on Sunday?"}'
```

```json
{ "reply": "We're closed on Sundays, but open Monday from 10 am. Want me to find you a time?", "conversation_id": "…", "tools": [] }
```

- `from`: the sender's phone number (any format) or, for anonymous chat, any stable id for that visitor.
- `channel`: `whatsapp`, `sms` or `chat` (default). It decides how the reply is formatted.
- A `204` response means the message was ignored (empty, or the sender is over 30 messages in 10 minutes).

A phone number sent here is trusted as the sender's identity, so only call this API from your own backend, never straight from a browser.

## Phone calls

A real phone number answered by the receptionist, through Twilio. The call's audio streams to this server, into the same voice engine as the browser test page, so barge-in, thinking sounds, tools, languages and caller notes all work the same. The caller's number is their identity, verified by the phone network, and links to their WhatsApp and SMS conversations.

1. In the [Twilio console](https://console.twilio.com/), buy a phone number with voice (check what's available for your country; some need address or business documents first).
2. Add to `.env`:

   ```bash
   TWILIO_ACCOUNT_SID=         # Account Info > Account SID (for transfers and SMS follow-ups)
   TWILIO_AUTH_TOKEN=          # Account Info > Auth Token
   PUBLIC_URL=https://<your-server>   # exactly the address Twilio calls, no trailing slash
   ```

3. Restart. It should list `Twilio phone calls` under Messages.
4. In the number's voice settings, set **A call comes in** to webhook `https://<your-server>/webhooks/twilio/voice`, method `POST`.
5. Call the number.

The webhook is checked against your auth token, and it answers with a media stream to `wss://<your-server>/twilio/media` carrying a token only this server can make, so nobody else can open a call as any number. Your server must accept WebSockets on the same address.

**Transfer to a person.** Set `phone.transfer_to` in `business.yaml` to a staff number. The agent then gets a `transfer_call` tool: it uses it when the caller asks for a person, when your `instructions` say so ("transfer emergencies straight away"), or when it can't help. It says a short "connecting you now", then Twilio dials the number. If the transfer fails, it says `phone.transfer_failed_reply` and the call carries on.

**Missed calls.** When someone calls and hangs up without saying anything, the receptionist can send them a message:

```yaml
phone:
  missed_call:
    via: sms
    message:
      en: "Sorry we missed you! Reply here or call back any time."
```

SMS goes from the number they called (it needs SMS enabled). WhatsApp only allows messages the business starts from an approved template, so for WhatsApp use `via: whatsapp` with `whatsapp_template: { name: ..., language: en }`, and set up the WhatsApp Cloud API keys. If they reply, the conversation continues on that channel with the call in its notes.

**Sound quality and speed.** Phone audio is 8 kHz, so the voice sounds like a normal phone call. Host the server near your Twilio region and your speech and LLM providers to keep replies quick.

Other telephony providers (Plivo, Exotel, Vonage) can be added the same way: a webhook that answers with a media stream, and a bridge in `src/telephony/`. Contributions welcome.

## WhatsApp calls

Customers tap the call button in your WhatsApp chat and the receptionist answers by voice. Calls that customers start are free on WhatsApp's side (you pay only for calls the business makes, which this server doesn't do), so this is the cheapest way to take voice calls. It runs alongside Twilio phone calls: use either or both.

The call's audio travels over WebRTC (Opus), straight between WhatsApp's media servers and this server, into the same voice engine as phone and browser calls. The caller's WhatsApp number is their verified identity, the same contact as their WhatsApp chats, SMS and phone calls.

1. Set up the [WhatsApp Cloud API](#whatsapp-cloud-api) first. Calls arrive on the same webhook.
2. Turn calling on for your business number. In WhatsApp Manager, open the number's **Call settings** and enable calling, or use the Graph API: `POST /<PHONE_NUMBER_ID>/settings` with `{"calling": {"status": "ENABLED"}}`. Check Meta's [Calling API docs](https://developers.facebook.com/documentation/business-messaging/whatsapp/calling) for the current requirements (some need a minimum messaging limit, and availability varies by country).
3. In your app's **WhatsApp > Configuration**, subscribe the webhook to the **calls** field as well as **messages**.
4. Make sure WhatsApp's media servers can reach this server over UDP (see below), restart, and the banner lists `WhatsApp voice calls`.
5. Call your business number from WhatsApp.

How a call is answered: WhatsApp sends a `connect` webhook with an SDP offer; the server answers with its own WebRTC peer, sends `pre_accept` (media connects while the phone still rings), then `accept` with the same answer, and the agent greets the caller. When either side hangs up, the call is saved like any other (`npm run calls`).

**Network.** Unlike phone calls, the audio doesn't come over your HTTPS address but over UDP. On a server with a public IP and an open firewall this works as is. Behind NAT (Docker, most cloud VMs) set:

```bash
WEBRTC_PUBLIC_IP=203.0.113.10     # the server's public IP
WEBRTC_PORT_RANGE=40000-40100     # UDP ports for call audio; open these in the firewall / publish them in Docker
# WEBRTC_STUN_URL=stun:stun.l.google.com:19302   # or let a STUN server find the public address
# WHATSAPP_MAX_CALLS=10           # calls answered at once; more are declined
# WHATSAPP_CALLS=off              # keep WhatsApp messages but don't answer calls
```

**Missed calls.** If the caller hangs up before saying anything, `phone.missed_call.message` is sent to them as a WhatsApp message (their call opened WhatsApp's customer service window, so no template is needed). Transfers to a person aren't available on WhatsApp calls yet.

## Staff inbox

The inbox at `/inbox` shows every conversation, live, and lets staff take over text conversations. Turn it on with a password:

```bash
INBOX_PASSWORD=   # long and random: it guards every customer conversation
```

Staff replies go out on the customer's channel, so each channel needs a way to send:

| Channel | Needs |
|---|---|
| WhatsApp | The WhatsApp Cloud API keys above, or `TWILIO_ACCOUNT_SID` and `TWILIO_WHATSAPP_NUMBER` (your Twilio WhatsApp sender, e.g. `+14155238886`) |
| SMS | `TWILIO_ACCOUNT_SID` and `TWILIO_PHONE_NUMBER` (the number customers text) |
| Your own chat | `MESSAGES_WEBHOOK_URL`: the server POSTs `{ "to": "<sender id>", "text": "...", "from": "staff" }` there, with `Authorization: Bearer <MESSAGES_API_KEY>` |

WhatsApp only lets the business write within 24 hours of the customer's last message, so reply while the conversation is fresh. A conversation a person has taken over stays open for 24 hours without messages (others close after `messages.session_minutes`); replying to one that already closed continues with the same customer in a new conversation.

The inbox is behind your server's HTTPS address like everything else. Sign-in sets an HttpOnly cookie that lasts 14 days; changing `INBOX_PASSWORD` signs everyone out. Ten wrong passwords from one address lock it out for ten minutes.

## Running more than one server

Open text conversations and pending confirmations are kept in the server's memory, and each sender's messages are handled one at a time there. Run one server process per business for now, or route each sender to the same instance.
