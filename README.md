# AI Receptionist

[![CI](https://github.com/chavangorakh1999/ai-receptionist/actions/workflows/ci.yml/badge.svg)](https://github.com/chavangorakh1999/ai-receptionist/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

An open-source, self-hosted AI receptionist for any business. It answers in a natural voice and in the caller's language, uses your business's own systems through MCP tools, and saves every conversation. You bring your own API keys, so there's no per-minute markup and your callers' data stays on your servers.

> **Status: early (pre-0.1).** Phone calls (through Twilio), WhatsApp voice calls, browser test calls, WhatsApp, SMS and chat messages, and a staff inbox work today ([roadmap](#roadmap)). Expect breaking changes.

## Features

- **Natural voice calls:** streaming speech-to-text, LLM and text-to-speech, with barge-in, end-of-turn detection, thinking sounds, "let me check" before live lookups, silence handling and a call time limit. Latency is shown for every turn.
- **Phone calls, WhatsApp calls and messages, SMS and chat:** a real phone number through Twilio, with transfer to a person and a message after missed calls; WhatsApp voice calls, free when the customer calls; and one receptionist on every channel, with replies laid out for each (plain speech on calls, bold labelled details on WhatsApp, plain text on SMS). See [docs/integrations.md](docs/integrations.md).
- **Speaks like your callers:** replies in the language they're speaking (English, Hindi and more), in everyday speech rather than translation.
- **Any business, one folder:** describe your business and write your own instructions in `business/`; nothing in the code is tied to one trade.
- **Does real work, safely:** your calendar, CRM or ordering system as MCP tools, behind a policy engine. Bookings and other changes are read back and run only after the caller says yes, and the agent can't claim something was done unless a tool did it.
- **Guardrails in code:** emergencies and talk of self-harm get a fixed, safe answer without asking the model; abusive callers are warned, then the call or chat ends; replies are checked against your never-say list and for made-up prices; Amazon Bedrock Guardrails plug in with one setting. Phone numbers are masked in logs, and old conversations can be deleted automatically.
- **Answers from your documents:** price lists, menus, policies and FAQs in a knowledge folder.
- **Knows returning callers:** callers are identified by phone number across calls and messages, with several people per number, and the agent gets notes from earlier conversations.
- **Staff inbox:** every conversation live in one page at `/inbox`; the agent flags the ones that need a person, and staff can take over a WhatsApp, SMS or chat conversation, reply and hand it back.
- **Every call saved:** in an embedded Postgres by default, or your own via `DATABASE_URL`.
- **Pluggable providers:** AWS Transcribe, Bedrock and Polly by default; Deepgram, any OpenAI-compatible LLM, ElevenLabs and OpenAI TTS also supported; mock providers to try it with no keys.

## Quick start

Requires Node.js 20 or newer (22 recommended). Clone the repository, then:

```bash
npm install
```

### Try it without any keys

```bash
npm run mock
```

Open http://127.0.0.1:3000 and click **Start call**. Mock mode does not understand speech: type messages instead, and the agent "speaks" in tones. Use it to check the audio path, barge-in (type while it is talking) and the UI.

### Real voice call (AWS)

By default everything runs on AWS: **Transcribe** for speech-to-text, **Bedrock** for the LLM and **Polly** (voice Kajal, Indian English and Hindi) for speech.

```bash
cp .env.example .env
```

1. In `.env`, set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (or use `AWS_PROFILE`), and `AWS_REGION` (default `ap-south-1`).
2. In the Bedrock console, open the model catalog, make sure your account has access to a fast model, and put its model ID (or inference profile ID) in `BEDROCK_MODEL_ID`.
3. Give the IAM user or role these permissions:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": [
      "bedrock:InvokeModel",
      "bedrock:InvokeModelWithResponseStream",
      "transcribe:StartStreamTranscription",
      "polly:SynthesizeSpeech",
      "polly:DescribeVoices"
    ],
    "Resource": "*"
  }]
}
```

Transcribe, Bedrock and Polly are billed per use (audio seconds, tokens and characters). Check the AWS pricing pages against your credits.

Other providers still work: set `STT_PROVIDER=deepgram`, `LLM_PROVIDER=openai-compatible` or `TTS_PROVIDER=elevenlabs` and fill in their keys.

```bash
npm run doctor   # checks config and makes one test request to each provider
npm run dev      # starts the server and reloads on code changes
```

Open http://127.0.0.1:3000, allow the microphone, and click **Start call**. **Use headphones**: otherwise the agent can hear itself through your speakers.

You can mix real and mock providers. For example, `STT_PROVIDER=mock` with a real LLM and TTS lets you type and hear real answers.

## Things to test

- **Barge-in:** start talking while the agent speaks. It should stop within a moment and answer what you said. The transcript strikes through the words you did not hear, and the agent's memory keeps only what was actually played.
- **Thinking out loud:** pause mid-sentence ("Hello... I wanted to ask about cleaning"). If the agent starts answering the first part, your continued speech cancels that reply and merges both parts into one turn.
- **Languages:** speak Hindi or switch mid-call. The agent replies in your language, written in Devanagari for TTS.
- **Provider failure:** use a wrong `LLM_API_KEY`. The agent apologises out loud instead of going silent, and hangs up politely after three failures in a row.
- **Silence:** say nothing after a reply. It reprompts once, then says goodbye and hangs up.
- **Grounding:** ask for a price that is not in the business folder. It should say it is not sure and offer to take a message.
- **Latency:** watch the table under the transcript. Aim for "Heard after" under about 1000 ms.

## Your business

Everything the receptionist knows about the business is in one folder, [`business/`](business). To run it for your business, change what's in there; nothing in the code is specific to any trade. It ships with a sample dental clinic so you can try it straight away.

| File | What goes in it |
|---|---|
| [`business.yaml`](business/business.yaml) | **`description`** (required): a few sentences on what you do, for whom, and what people call about. **`instructions`**: your playbook in plain words, the way you'd brief a new person at the front desk: how to handle each kind of caller, what to ask, what to offer, what never to do. This is what makes the agent an expert at *your* job, and it takes priority over the built-in style guidance. Also the name, hours, the agent's name and `role`, greeting, languages, short `facts`, and voice settings. |
| [`mcp.yaml`](business/mcp.yaml) | The tools: what the agent can actually *do* (book, check stock, look up an order). No file means no tools, and the agent takes messages instead. See [Tools over MCP](#tools-over-mcp). |
| [`knowledge/`](business/knowledge) | Longer documents it answers from: menus, price lists, policies, FAQs. See [Knowledge](#knowledge). |

Changes to `business.yaml` apply to the next call; restart after changing tools or knowledge. `npm run doctor` checks all three.

## Channels: phone calls, WhatsApp, SMS and chat

The same receptionist answers phone calls on a real number (Twilio), WhatsApp voice calls (free for customer-started calls, over WebRTC), WhatsApp messages (Meta's Cloud API or Twilio), SMS (Twilio) and your own chat or app (a small HTTP API), alongside browser test calls. On the phone it can transfer the caller to a person (`phone.transfer_to`) and message people who hung up without speaking (`phone.missed_call`). Each turns on when its keys are in `.env`, and a phone number is the same contact on every channel. Replies are formatted for the channel automatically, and `channels:` in `business.yaml` adds your own rules per channel, such as "after a booking, always send the address". Setup for each provider, step by step: **[docs/integrations.md](docs/integrations.md)**.

## Knowledge

Put the business's documents in [`business/knowledge/`](business/knowledge): Markdown or text files (FAQs, policies, aftercare) and CSV files (price lists, one row per item). PDF support comes later; paste the text into a `.md` file for now. Restart after changing it.

- Up to about 12,000 characters (a few pages), everything goes into the prompt, so nothing can be missed.
- Larger folders are searched on every turn and the best matches go with that turn; the model can also call `search_knowledge` with its own English query, so a Hindi question still finds English documents and synonyms ("kids" → "children") still work.

Change the cut-off with `KNOWLEDGE_INLINE_CHARS`, and the folder with `KNOWLEDGE_DIR`. `npm run doctor` shows what was loaded.

## Tools over MCP

The receptionist uses your business's systems (calendar, CRM, booking software) through [MCP](https://modelcontextprotocol.io) servers listed in [`business/mcp.yaml`](business/mcp.yaml). What the agent can do is decided by these tools: it reads each tool's description to know when to use it and asks for what the tool needs. The sample starts a **demo calendar** (`examples/demo-calendar`), so you can try booking straight away:

- "Do you have anything tomorrow evening?" → she says "let me check", looks it up and offers times.
- "Book a cleaning at 4 for Rahul, my number is 98765 43210" → she reads the details back ("So that's a cleaning on Friday, 11 December at 4 pm for Rahul… Shall I book it?") and books only after you say yes.
- "What bookings do I have?" or "Cancel my booking" work the same way.

The demo keeps bookings in memory until you restart the server.

Every tool call passes a **policy engine** before it runs:

| Policy | What happens |
| --- | --- |
| `auto` | Runs straight away (lookups) |
| `auto_notify` | Runs, then the agent tells the caller what it did |
| `confirm` | The server reads the exact details back to the caller (from your `confirm` template) and runs the tool only if the caller's next reply is a clear yes and the details are unchanged. The model can't confirm on the caller's behalf |
| `deny` | Never shown to the model. Any tool you don't list is denied |

Also enforced: arguments are checked against the tool's schema, limits per call (`limits` in `mcp.yaml`), timeouts, no automatic retry of bookings that time out (the caller is told the staff will confirm), and tool output is passed to the model as data, never as instructions.

To use your own system, replace the `calendar` server in `mcp.yaml` with yours: `stdio` for a local command, or `http` with a `url` (and `auth: bearer_env:VAR` for a token in `.env`). Then list the tools you want, with a policy, a clear `alias` and `description`, and a `confirm` sentence per language for anything that changes data. `npm run doctor` shows what is connected and exposed. Delete `mcp.yaml` to run without tools (the agent then takes messages).

## Saved calls

Every call is saved after each turn: what was actually said (cut where the caller interrupted), every tool call and its result, the caller's language and how the call ended. It runs on an embedded Postgres in `data/`, so there is nothing to install.

```bash
npm run calls
```

lists recent calls, and `npm run calls -- <id>` (the first characters of the id are enough) prints one transcript with its tool calls.

Set `DATABASE_URL=postgres://…` to use your own Postgres server instead (the tables are created on start), or `STORE=none` to save nothing.

## Staff inbox

Set `INBOX_PASSWORD` in `.env` (a long one: it guards every conversation) and open `/inbox`. Staff sign in with the password and their name.

- **Every conversation, live:** calls and messages from all channels, latest first, with a live call's transcript updating as it goes. Filter by **Needs a person**, **Open** or **All**.
- **The agent asks for a person** with its `ask_staff` tool: when the customer asks for one, has a complaint, or needs something it can't do. The conversation is flagged with the reason, and the agent tells the customer someone will reply (or call back, on a call).
- **Take over:** on WhatsApp, SMS and chat, staff can take over and reply; the message goes out on the customer's channel, and the agent stays quiet until they **hand it back**, then carries on knowing what was said. Calls can't be answered from the inbox: call the customer back, or transfer live calls with `phone.transfer_to`.

Replies need a way to send on each channel: the WhatsApp Cloud API keys (or Twilio with `TWILIO_WHATSAPP_NUMBER`), Twilio with `TWILIO_PHONE_NUMBER` for SMS, and `MESSAGES_WEBHOOK_URL` for your own chat. See [docs/integrations.md](docs/integrations.md#staff-inbox).

## Guardrails

The model is told the rules in its prompt, but prompts can be talked around. These checks run in code, around the model, so they hold even when it slips. Set them in `guardrails:` in `business.yaml` (the sample clinic has an example of each).

| Check | When | What happens |
|---|---|---|
| **Self-harm** (built in) | Before the model sees the message | Talk of suicide or self-harm in English, Hindi (both scripts) or Marathi gets a fixed, caring reply with where to get help, and the conversation is flagged for staff. Add your country's helpline in `guardrails.self_harm.reply` (the sample uses India's Tele-MANAS, 14416, and 112). |
| **Emergencies** (`emergency:`) | Before the model | Your list of urgent situations ("can't breathe", "बेहोश"…) gets your fixed line straight away, and a staff flag. |
| **Abuse** (built in) | Before the model | Profanity, slurs and threats (English and Hindi, plus your own `words:`): a warning first, then at `max_strikes` a goodbye and the call is hung up, or the chat ended and the sender ignored for `block_minutes`. |
| **Never say** (`never_say:`) | Every reply, before it is spoken or sent | A reply that matches (medicine names, doses, competitor names, legal advice…) is replaced by your safe line. Name the specific things, not words like "medicine" that also appear when the agent correctly refuses. |
| **Prices** (`check_prices: true`) | Every reply | A reply naming an amount (₹500, 800 rupees, ५०० रुपये) found nowhere in your facts, instructions, knowledge or a tool result is replaced with `price_reply`, and flagged. Amounts spoken in words aren't checked. |
| **Outcome guard** (always on) | Every reply | No "it's booked" unless a tool really did it. |

Patterns are words or phrases (whole words in any script, case and spacing ignored) or regular expressions between slashes: `"/\\b\\d+\\s*mg\\b/"`. Flags show up under **Needs a person** in the [staff inbox](#staff-inbox). Staying on topic is handled by the prompt, not by a code check: a caller who chats about the weather gets a polite steer back.

**Amazon Bedrock Guardrails** add content filters (hate, insults, sexual, violence, prompt attacks), denied topics and word filters on Bedrock's side. Create one in the Bedrock console and set `BEDROCK_GUARDRAIL_ID` (and `BEDROCK_GUARDRAIL_VERSION`, default `DRAFT`). Each reply is checked before it is spoken, and a blocked one is replaced with the guardrail's own "blocked" message, so write that message the way your receptionist talks. If you add the sensitive-information filter, set phone numbers and names to *mask* or leave them out: blocking them stops bookings, which need both. Bedrock charges for guardrail checks.

**Personal data:** phone numbers in logs are masked to their last four digits, and secret headers are hidden. What callers and the agent said is logged only when `LOG_CONVERSATION_TEXT=on` (on by default only when running in a terminal); the full transcript stays in the database. Set `RETENTION_DAYS=90` (for example) to delete conversations with no activity for that long, and the names of people not heard from since, at startup and then daily.

## Callers and simultaneous calls

Any number of calls can run at once, and each is its own conversation: its own history, its own tool confirmations and limits, its own cached tool results and its own saved record. One caller can never confirm, see or hear anything from another caller's call.

**The phone number is the caller.** A call, a WhatsApp chat and an SMS from the same number are one contact (`phone:+919876543210`, whatever format the number arrives in; `DEFAULT_COUNTRY_CODE` fills in numbers without one, default 91). On the test page, type a number in **Call as phone number** to call as it; leave it empty and the browser's own random id is used instead (**New caller** resets it).

**Several people can share a number** (a family phone, a shop). The number tells the agent the household, not the person: when it matters, it asks who it's speaking with (or checks "am I speaking with Rahul?" if only one person is known) and records the answer with the built-in `identify_caller` tool. Each person is a member of the number, and each conversation is marked with who it was with. Someone booking for a family member is fine; the booking uses that person's name.

**Context from earlier conversations.** When a number gets in touch again within 90 days, the agent gets short notes: who is known on the number, and its last 4 calls and chats with when, which channel, who it was with, what tools actually did (for example the booking made) and how it ended. It only applies a person's notes once it knows it's them, shares them only with that person, checks with a tool before relying on them, and never counts an earlier conversation as a yes now. A number typed on the test page is only trusted while the server listens on this machine alone; a browser id is never trusted, so with it the agent reveals nothing from earlier calls unless the caller says it first.

`npm run calls -- --caller 9876543210` lists a number's calls and the people on it (or `--caller web:<id>` for a browser).

Every tool call tells your MCP server which conversation and caller it is for, in `_meta`: `receptionist/conversation_id`, `receptionist/caller_id`, `receptionist/channel`, `receptionist/workspace_id` and `receptionist/caller_verified`. Use them to scope what you return, never as authentication on their own.

## Tuning

| Symptom | Try |
| --- | --- |
| Agent cuts you off mid-sentence | Raise `STT_ENDPOINTING_MS` (e.g. 800) |
| Agent never notices you finished (Transcribe) | Lower `STT_VAD_THRESHOLD`; check the mic level bar moves when you speak |
| Agent is slow to respond | Use a faster LLM; check the LLM first token column |
| Agent stops for a cough or "hmm" | Raise `voice.barge_in_min_words` in `business/business.yaml` |
| Agent interrupts itself | Use headphones; echo from speakers reaches the mic |
| Voice sounds flat or robotic (ElevenLabs) | Lower `ELEVENLABS_STABILITY` (e.g. 0.3); try `ELEVENLABS_MODEL_ID=eleven_turbo_v2_5`; pick a conversational voice |
| Too many "hmm"s, or none | Change `voice.thinking_filler_ms` in `business/business.yaml` (higher = fewer, 0 = off) or edit `voice.thinking_fillers` |
| Calls run too long | Lower `voice.max_call_seconds` in `business/business.yaml` (default 300); the agent also hangs up by itself once the caller is done |
| Agent hangs up too early or never | Check the transcript: it ends the call after a goodbye; adjust the "Ending the call" rules in `src/config/business.ts` |
| Replies feel slow to start | Set `voice.reply_mode: stream` in `business/business.yaml` (speaks after the first sentence instead of the whole reply) |
| Voice too fast or slow | `ELEVENLABS_SPEED` (default 0.92) or `POLLY_RATE` (default 92%) |
| Hindi sounds translated or formal | Edit the per-language lines in `business/business.yaml`, and write the words your callers use into `instructions` |
| Choppy audio | Check the TTS first audio column; try another voice or model |
| `fetch failed` behind a corporate proxy | Run with `NODE_USE_ENV_PROXY=1` (Node 22.21 or newer) so Node uses `HTTPS_PROXY` |

## How it works

```
Browser mic ─(16 kHz PCM over WebSocket)─▶ VoiceSession ─▶ Transcribe or Deepgram (streaming STT)
                                              │  end of turn
                                              ▼
                                      LLM (streaming) ─▶ sentence chunker ─▶ TTS (per sentence, streaming)
                                              │
Browser speakers ◀─(16–24 kHz PCM over WebSocket)┘
```

| Path | What it is |
| --- | --- |
| `src/voice/session.ts` | Turn-taking, barge-in, history truthfulness, silence handling, metrics |
| `src/voice/sentence-chunker.ts` | Splits streaming LLM text into speakable sentences (handles decimals, "Dr.", Devanagari) |
| `src/sdk/types.ts` | Provider interfaces: `STTProvider`, `LLMProvider`, `TTSProvider` |
| `src/plugins/` | AWS Transcribe, Bedrock and Polly; Deepgram, OpenAI-compatible LLM, ElevenLabs, OpenAI TTS; mocks |
| `src/config/business.ts` | `business.yaml` schema and the voice system prompt |
| `src/mcp/` | MCP host, the tool policy engine (`gate.ts`) and built-in tools |
| `src/agent/` | Outcome guard, guardrails (emergency, self-harm, abuse, never-say, prices) and notes on returning callers |
| `src/knowledge/` | Knowledge folder loading and search |
| `src/identity/` | Phone numbers as caller ids, and members per number |
| `src/messaging/` | Text conversations, and the WhatsApp, Twilio and messages API webhooks |
| `src/telephony/` | Phone calls: Twilio media stream bridge, μ-law audio, transfer and missed-call follow-up; WhatsApp calls over WebRTC with Opus audio |
| `src/config/prompt-text.ts` | The prompt for text channels, with formatting per channel |
| `src/store/` | Saved conversations (embedded Postgres or `DATABASE_URL`) |
| `src/inbox/` | Staff inbox: sign-in, live list, take over and reply, the `ask_staff` tool (page in `public/inbox.html`) |
| `business/` | The business: `business.yaml`, `mcp.yaml`, `knowledge/` |
| `examples/demo-calendar/` | A demo calendar MCP server for trying bookings |
| `public/` | Test-call page: mic capture worklet, gapless playback, transcript, latency table |

Provider endpoints, model names and parameters change. Each plug-in links to the docs to check.

## Deploying

Run it on anything that keeps one Node.js process running and supports WebSockets: a VM (EC2, Lightsail), or a platform such as Railway, Render or Fly.io. Serverless platforms that cut connections after a few minutes and don't keep files (Vercel, for example) aren't a good fit. Put it behind HTTPS (browsers only allow the microphone over HTTPS), set `HOST=0.0.0.0`, and set `DATABASE_URL` if the disk isn't persistent. The test call page has no login yet, so don't leave it open to the internet (the staff inbox has its own password); see [SECURITY.md](SECURITY.md).

## Responsible use

- **Tell callers they're talking to an AI.** `agent.disclose_ai` is on by default; check what the law requires where you operate.
- **Conversations are personal data.** Transcripts and caller numbers are saved (`STORE=none` turns that off). Tell callers, keep only what you need (`RETENTION_DAYS`), and follow your local privacy law (for example India's DPDP Act or the GDPR).
- **It can make mistakes.** Keep a person reachable, keep anything risky behind `confirm` or `deny` in `mcp.yaml`, and don't use it for emergencies or medical, legal or financial advice. The sample business sends emergencies to a hospital.
- Speech, LLM and voice providers process the audio and text under their own terms, and charge for it.

## Development

```bash
npm test
```

```bash
npm run typecheck
```

Tests use fake providers and need no keys. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Roadmap

1. **Voice spike**: a natural browser call, with latency measured for each stage (done)
2. **Agent core**: MCP tools with a policy engine, outcome guard, knowledge, and saved conversations in Postgres (done)
3. **Channels**: phone calls with transfer and missed-call follow-up, WhatsApp voice calls, WhatsApp, SMS and chat, and a staff inbox (done)
4. Open-source 0.1, then a hosted version

## Contributing

Contributions are welcome: bug reports, fixes, provider plug-ins, languages and docs. Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Gorakh Chavan. Provider names (AWS, Deepgram, ElevenLabs, OpenAI and others) are trademarks of their owners; this project isn't affiliated with them.
