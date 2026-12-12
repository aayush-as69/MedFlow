# Deployment

## Docker Compose
`docker compose up --build` starts PostgreSQL 16 and the app (port 3000). The container applies the schema with `drizzle-kit push --force` then runs `next start`. Health: `GET /api/health`. Redis is not part of the stack because nothing uses it.

## Production checklist
1. Provision PostgreSQL; set `DATABASE_URL`; prefer applying `drizzle/0000_medflow_initial.sql` over `push --force`.
2. Set `MEDFLOW_AUTO_SEED=false` and `MEDFLOW_DEMO_MODE=false`. Create the first hospital/admin yourself (there is no onboarding UI — insert via SQL or adapt `src/server/seed.js`).
3. Terminate TLS in a reverse proxy; forward `x-forwarded-for`/`host`; the cookie becomes `Secure` when the request protocol is https.
4. Run a **single** app instance, or accept that rate limiting is per instance. Schedule `POST /api/agents/recover` (e.g. every minute) because no external worker exists.
5. Provide `GEMINI_API_KEY`/`OPENAI_API_KEY` only if using an LLM narrative provider.
6. Back up PostgreSQL; schedule `POST /api/admin/retention/run` according to your policy.
7. Ship logs (JSON on stdout) to your log platform.

CI: `.github/workflows/ci.yml` (typegen, tsc, build, integration tests, evaluation). It has not been run on GitHub.
