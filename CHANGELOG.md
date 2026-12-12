# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

### Added
- Guardrails in code: a built-in self-harm check and your own emergency rules answer with a fixed line before the model sees the message, and flag the conversation for staff; abusive callers get a warning, then the call is hung up or the chat ended; replies are checked against `guardrails.never_say` and, with `check_prices`, for amounts nobody gave the model.
- Amazon Bedrock Guardrails on every reply with `BEDROCK_GUARDRAIL_ID`.
- Privacy: phone numbers masked in logs, conversation text logged only with `LOG_CONVERSATION_TEXT`, and `RETENTION_DAYS` to delete old conversations.
- Each language speaks like itself: its own reactions, pause words, thinking sounds, "let me check" lines and example sentences written natively (English, Hindi, Marathi), instead of English ones translated.
- Staff inbox at `/inbox` (password sign-in): every conversation live, an `ask_staff` tool that flags conversations needing a person, and take over / reply / hand back on WhatsApp, SMS and chat.
- WhatsApp voice calls (Cloud API Calling): customer-started calls are answered over WebRTC with Opus audio, free on WhatsApp's side, with a WhatsApp message after missed calls. Runs alongside Twilio phone calls.
- Browser voice calls with streaming speech-to-text, LLM and text-to-speech; barge-in, end-of-turn detection, silence handling and per-turn latency metrics.
- Providers: AWS Transcribe, Bedrock and Polly (default); Deepgram, OpenAI-compatible LLMs, ElevenLabs and OpenAI TTS; mock providers for working without keys.
- Natural speech: thinking sounds, "let me check" before live lookups, replies in the caller's language, call time limit and hang-up when the caller is done.
- Tools over MCP behind a policy engine (`auto`, `auto_notify`, `confirm`, `deny`), with server-worded confirmations, limits and timeouts.
- Outcome guard: the agent can't claim something was booked, ordered or cancelled unless a tool did it.
- Knowledge folder (Markdown, text, CSV) included in the prompt or searched per turn.
- Every conversation saved in Postgres (embedded by default, or `DATABASE_URL`); `npm run calls` to read them.
- Callers identified by phone number across calls and messages, several people per number, and notes from earlier conversations.
- One `business/` folder for any kind of business: description, instructions, tools and knowledge.
- `npm run doctor` to check configuration and keys.
- Text channels: WhatsApp Cloud API, Twilio SMS and WhatsApp, and a messages API for your own chat or app, sharing tools, knowledge, the outcome guard and saved conversations with calls.
- Replies formatted per channel, and per-channel business instructions (`channels:` in `business.yaml`).
- Clean shutdown on Ctrl+C or SIGTERM, saving open conversations.
- Phone calls on a real number through Twilio Media Streams, with the caller's number as a verified identity, transfer to a person (`phone.transfer_to`) and a message after missed calls (`phone.missed_call`, by SMS or WhatsApp template).
