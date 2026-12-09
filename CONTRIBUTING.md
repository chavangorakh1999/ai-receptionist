# Contributing

Thanks for helping. Bug reports, fixes, new provider plug-ins, translations and docs are all welcome.

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree on the approach.
- Nothing in the core may be specific to one kind of business. Business details belong in `business/` (description, instructions, tools, knowledge), not in `src/`.
- Be kind. This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- Found a security problem? Don't open an issue; see [SECURITY.md](SECURITY.md).

## Set up

Requires Node.js 20 or newer (22 recommended).

```bash
npm install
```

```bash
npm run mock
```

`npm run mock` runs everything with fake providers, so you need no API keys to work on the call flow, the UI, tools or storage. For real voice, copy `.env.example` to `.env`, add keys, and run `npm run doctor`.

## Making a change

1. Fork the repository and create a branch, e.g. `fix/barge-in-echo` or `feat/sarvam-stt`.
2. Make the change, with a test. The session tests in `test/` use fake providers and run in seconds.
3. Check it:

   ```bash
   npm run typecheck
   ```

   ```bash
   npm test
   ```

4. Update the README if behaviour or configuration changed, and add a line to `CHANGELOG.md` under "Unreleased".
5. Open a pull request describing what changed and how you tested it. For voice changes, say which providers you tried on a real call.

## Guidelines

- TypeScript, strict mode. Keep dependencies few; explain any new one in the pull request.
- Anything that can be said to a caller in more than one language takes per-language text (`{ en: ..., hi: ... }`), written the way people actually talk, not translated word for word.
- Tools that change data (bookings, orders) must keep going through the policy engine in `src/mcp/gate.ts`. Never let the model's own words count as a caller's confirmation.
- A new provider is a plug-in implementing `STTProvider`, `LLMProvider` or `TTSProvider` from `src/sdk/types.ts`, registered in `src/plugins/registry.ts`, with a check in `src/doctor.ts` and a link to the provider's docs.
- Never commit `.env`, real call recordings or transcripts, or customer data.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
