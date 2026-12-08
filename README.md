# AI Receptionist: phase 1 voice spike

An open-source, self-hosted AI receptionist. This first milestone is a **browser voice call**: you talk to the agent from a web page, and it answers with streaming speech-to-text, any LLM, and streaming text-to-speech. It supports barge-in, end-of-turn detection, silence handling and latency measured for each turn.

It has no phone numbers, tools or database yet. Those come in later phases.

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

### Real voice call

```bash
cp .env.example .env
```

Fill in `.env`:

| What | Variables | Notes |
| --- | --- | --- |
| Speech-to-text | `DEEPGRAM_API_KEY` | Streaming STT; `nova-3` with `language=multi` covers English and Hindi |
| LLM | `LLM_API_KEY`, `LLM_MODEL`, optionally `LLM_BASE_URL` | Any OpenAI-compatible API: OpenAI, Groq, OpenRouter, Together, a local Ollama |
| Text-to-speech | `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID` | Run `npm run voices` to list your voice IDs. Or set `TTS_PROVIDER=openai` |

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
- **Grounding:** ask for a price that is not in `business.yaml`. It should say it is not sure and offer to take a message.
- **Latency:** watch the table under the transcript. Aim for "Heard after" under about 1000 ms.

## Customise the business

Edit [`business.yaml`](business.yaml): the name, hours, greeting, languages, facts, and voice settings such as barge-in sensitivity and silence timeouts. Changes apply to the next call; no restart is needed.

## Tuning

| Symptom | Try |
| --- | --- |
| Agent cuts you off mid-sentence | Raise `STT_ENDPOINTING_MS` (e.g. 500) |
| Agent is slow to respond | Use a faster LLM; check the LLM first token column |
| Agent stops for a cough or "hmm" | Raise `voice.barge_in_min_words` in `business.yaml` |
| Agent interrupts itself | Use headphones; echo from speakers reaches the mic |
| Choppy audio | Check the TTS first audio column; try another voice or model |
| `fetch failed` behind a corporate proxy | Run with `NODE_USE_ENV_PROXY=1` (Node 22.21 or newer) so Node uses `HTTPS_PROXY` |

## How it works

```
Browser mic ─(16 kHz PCM over WebSocket)─▶ VoiceSession ─▶ Deepgram (streaming STT)
                                              │  end of turn
                                              ▼
                                      LLM (streaming) ─▶ sentence chunker ─▶ TTS (per sentence, streaming)
                                              │
Browser speakers ◀─(24 kHz PCM over WebSocket)┘
```

| Path | What it is |
| --- | --- |
| `src/voice/session.ts` | Turn-taking, barge-in, history truthfulness, silence handling, metrics |
| `src/voice/sentence-chunker.ts` | Splits streaming LLM text into speakable sentences (handles decimals, "Dr.", Devanagari) |
| `src/sdk/types.ts` | Provider interfaces: `STTProvider`, `LLMProvider`, `TTSProvider` |
| `src/plugins/` | Deepgram, OpenAI-compatible LLM, ElevenLabs, OpenAI TTS and mock providers |
| `src/config/business.ts` | `business.yaml` schema and the voice system prompt |
| `public/` | Test-call page: mic capture worklet, gapless playback, transcript, latency table |

Provider endpoints, model names and parameters change. Each plug-in links to the docs to check.

## Development

```bash
npm test          # unit and session tests with fake providers
npm run typecheck
```

## Roadmap

1. **Voice spike** (this): a natural browser call, with latency measured for each stage
2. Agent core: conversation state, outcome guard, MCP tools with a policy engine, knowledge, Postgres
3. First real call: phone provider, WhatsApp, transfer, missed-call follow-up, inbox
4. Open-source 0.1, then a hosted version
