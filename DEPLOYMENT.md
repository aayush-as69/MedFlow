# Deployment

## Docker Compose (local demo)
`docker compose up --build` starts PostgreSQL 16 and the app (port 3000) with demo mode and auto-seeding turned on. The container applies the versioned migrations with `drizzle-kit migrate`, then runs `next start`. Health: `GET /api/health`. Redis is not part of the stack because nothing uses it.

## Production checklist
1. Provision PostgreSQL 13 or newer (the migrations use the `btree_gist` extension) and set `DATABASE_URL`. Apply schema changes only with `npm run db:migrate` (the Docker image does this on start). Never use `drizzle-kit push --force` against a database with real data: it can drop columns to match the schema.
2. Leave `MEDFLOW_AUTO_SEED` and `MEDFLOW_DEMO_MODE` unset (they are off unless exactly `true`). Create the first hospital and admin yourself (there is no onboarding UI; insert via SQL or adapt `src/server/seed.js`).
3. Terminate TLS in a reverse proxy and set `TRUST_PROXY` to the number of proxies in front of the app (1 on Render or behind one nginx), so rate limits and audit records use the real client address. Session cookies are `Secure` in production builds; HSTS is sent and takes effect once the site is served over HTTPS.
4. Run a **single** app instance, or accept that rate limiting is per instance. Schedule `POST /api/agents/recover` (for example every minute, as a user with `agents:run`) because no external worker exists; listing executions no longer triggers recovery.
5. Provide `GEMINI_API_KEY`/`OPENAI_API_KEY` only if using an LLM narrative provider.
6. Back up PostgreSQL (for example nightly `pg_dump` plus WAL archiving, and test a restore). Schedule `POST /api/admin/retention/run` according to your policy; audit history younger than 365 days is never removed.
7. Ship logs (JSON on stdout) to your log platform.

## Databases created before versioned migrations
Earlier instructions created the schema with `drizzle-kit push`, which leaves no migration history, so `db:migrate` would try to create existing tables. For such a database, apply `drizzle/0001_overlap_guards.sql` by hand, then record both migrations as applied (or dump the data, migrate an empty database and restore).

## CI
`.github/workflows/ci.yml` runs `npm ci`, lint, typecheck, unit tests, the migrations (and checks they match the schema), the build, the API tests, the agent evaluation and the Playwright smoke test against a Postgres service.
