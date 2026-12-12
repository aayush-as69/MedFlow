# Known limitations and unmet requirements

This list is deliberately explicit. Items marked **NOT DELIVERED** were requested and are not in the code.

## Requested but NOT delivered
| Requested | Reality | Why |
|---|---|---|
| Python, FastAPI, Pydantic, SQLAlchemy | Backend is JavaScript route handlers in Next.js with Zod + Drizzle | The runtime available here is Next.js + PostgreSQL only |
| Alembic migrations | Versioned Drizzle SQL migrations in `drizzle/`, applied with `npm run db:migrate` (Docker and CI do the same) | Same |
| Redis, Celery (durable worker) | Workflows run in the API process with a DB lease, checkpoints and a recovery sweep (`POST /api/agents/recover`, or a per-execution resume). A process crash is recovered only when someone or a scheduler calls the sweep | No worker/broker infrastructure |
| LangGraph | Custom state machine (`src/server/workflow.js`) | Python library |
| OpenTelemetry | Structured JSON request logs (request id, user, latency) only; no traces/metrics export | Not implemented |
| Pytest | Node `node:test` integration tests + Playwright script | Python not used |
| GitHub Actions | Workflow file provided (`.github/workflows/ci.yml`); every step was run locally, but the workflow itself has not run on GitHub yet | No GitHub runner here |
| Secrets manager, TLS termination | Env vars only; TLS expected at a reverse proxy; `Secure` cookie set when served over HTTPS | Deployment-specific |
| Secure file handling | The app accepts no file uploads, so there is nothing to handle | n/a |

## Behavioural limitations
- **Agents are deterministic rule engines.** "Gemini/OpenAI support" means an adapter used only to write a narrative summary (`src/server/llm.js`). It was **not exercised against a real provider** (no API keys here); the fallback path (`none`) is what the tests cover. LLM output is untrusted and cannot create actions.
- **Rate limiting is in-memory** per process (600 req/min/IP, 8 login attempts/min/email); it is not shared across instances.
- **Four-eyes approval** is per workflow requester; any user holding the needed permission may approve. Transfer approval *types* are not tied to roles.
- Weekly-hour verification uses a rolling 7-day window ending at the shift end; it does not model contract-specific rules or time zones (UTC throughout).
- Equipment reservation and staff shift overlaps are refused by the verifier and, as a backstop, by Postgres exclusion constraints (`drizzle/0001_overlap_guards.sql`).
- Ward capacity is an operational limit stored per ward, not derived from staffing.
- The 24h capacity outlook is a transparent heuristic, not a statistical forecast.
- Session idle timeout is fixed at 60 minutes; absolute lifetime is configurable.
- Retention is a manual job (`POST /api/admin/retention/run`), not scheduled.
- Fault injection (`faults` on workflow start) exists for demos/tests; it is restricted to `demo:manage` users in the demo hospital.
- No formal security review, penetration test, accessibility audit with assistive technology, or load test has been done. Accessibility has only automated structural checks (landmarks, named buttons, dialog semantics, keyboard-focusable controls).
- Frontend tests are a single Playwright smoke script rather than a full suite.
- TypeScript checking covers only Next.js generated route types (`checkJs` is off); the source is JavaScript.
- List endpoints return capped lists (`limit`, default 50–100, max 500) without cursor pagination.
