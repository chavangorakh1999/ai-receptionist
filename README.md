# AI Receptionist

An open-source, self-hosted AI receptionist. This first milestone is a **browser voice call**: you talk to the agent from a web page, and it answers with streaming speech-to-text, an LLM, and text-to-speech. AWS (Transcribe, Bedrock, Polly) is the default; Deepgram, OpenAI-compatible LLMs and ElevenLabs are also supported. It supports barge-in, end-of-turn detection, silence handling and latency measured for each turn.

It works for any business: you describe yours in one folder, `business/`, and plug in its systems as MCP tools. It has no phone numbers yet; that comes in phase 3.

## Quick start

Requires Node.js 20 or newer.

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
| `public/` | Test-call page: mic capture worklet, gapless playback, transcript, latency table |

Provider endpoints, model names and parameters change. Each plug-in links to the docs to check.

## Development

```bash
npm test          # unit and session tests with fake providers
npm run typecheck
```

## Roadmap

1. **Voice spike**: a natural browser call, with latency measured for each stage (done)
2. **Agent core**: MCP tools with a policy engine, outcome guard, knowledge, and saved conversations in Postgres (done)
3. First real call: phone provider, WhatsApp, transfer, missed-call follow-up, inbox
4. Open-source 0.1, then a hosted version
