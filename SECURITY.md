# Security policy

## Reporting a vulnerability

Please **don't open a public issue**. Report it privately through GitHub: [Report a vulnerability](https://github.com/chavangorakh1999/ai-receptionist/security/advisories/new).

Include what you found, how to reproduce it, and what an attacker could do with it. You'll get a reply within a week. Once a fix is released, you'll be credited unless you'd rather not be.

## Supported versions

The project is pre-1.0. Fixes go into `main` only.

## Especially in scope

- A caller getting the agent to run a tool that changes data (a booking, an order) without their own confirmation, or with someone else's.
- One caller seeing or hearing anything from another caller's conversation, or another number's history.
- Instructions inside tool results, documents or earlier transcripts taking control of the agent (prompt injection) in a way that gets past the policy engine or the outcome guard.
- Leaking API keys, `.env` values or saved conversations.

## Running it safely

- Keep `.env` out of version control and give each provider key only the permissions it needs.
- The server listens on `127.0.0.1` by default. Before exposing it, put it behind HTTPS, and remember the test page has no login: anyone who can reach it can place calls on your provider accounts.
- Saved conversations contain personal data. Protect the database (`data/` or your `DATABASE_URL`) accordingly.
