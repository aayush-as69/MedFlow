# MedFlow — Verified Multi-Agent Hospital Operations Coordination

MedFlow is an operations command center for hospital administrators, bed coordinators, nursing supervisors, equipment managers, transfer and discharge-logistics coordinators, and auditors. Specialist agents analyse live data and **propose** operational actions. A separate, deterministic **verification engine** re-checks every proposal against the database, and an authorized **human approves** before anything is committed.

> **Scope & safety.** MedFlow coordinates *operations* only. It never diagnoses, prescribes, authorizes clinical discharge or decides treatment. All shipped data is **synthetic**. No HIPAA, DPDP or other regulatory compliance is claimed (see `SECURITY.md`, `LIMITATIONS.md`).

> **Read this first — stack deviation.** The brief asked for Python/FastAPI, Celery, Redis, LangGraph, Alembic and OpenTelemetry. The platform this was built on runs **Next.js + PostgreSQL (Drizzle)** only, so the backend is implemented as **JavaScript route handlers inside Next.js** with a purpose-built workflow engine. Everything is JavaScript/JSX (no TypeScript sources). The full list of what was and was not delivered is in [`LIMITATIONS.md`](LIMITATIONS.md).

## Problem statement
Hospital operations run on spreadsheets, phone calls and disconnected tools. MedFlow answers: which beds are eligible, which transfers are late, where shifts are uncovered, which equipment is usable, which authorized discharges wait on admin steps, which AI recommendations were independently verified.

## Architecture
```
Browser (Next.js App Router, JSX, TanStack Query, RHF+Zod, Recharts)
   │  HTTPS, httpOnly SameSite=Strict session cookie, CSRF header
   ▼
/api/[...path]  router ── auth ─ RBAC ─ rate limit ─ validation (Zod) ─ audit
   │
   ├─ Commands (transactional write side) ──► Verification Engine (independent, deterministic)
   │        row locks → verify → write → audit, one DB transaction
   ├─ Workflow Engine (state machine, checkpoints, lease, retries, DLQ, approvals)
   │        └─ Supervisor ─► Bed | Staff | Equipment | Transfer | Discharge | Ops agents (read-only tools)
   └─ Metrics (single source for dashboard, analytics and the Ops agent)
   ▼
PostgreSQL (Drizzle schema, 40 tables, partial unique indexes, check constraints)
```
Details: [`ARCHITECTURE.md`](ARCHITECTURE.md), [`AGENTS.md`](AGENTS.md), [`VERIFICATION.md`](VERIFICATION.md).

## Feature matrix
| Area | Status |
|---|---|
| Command Center, Bed, Staff, Equipment, Transfer, Discharge, Agent Monitor, Verification & Audit, Alerts, Analytics, Users/Roles, Configuration | Implemented, backed by real APIs, with loading/empty/error states and role-based UI |
| Supervisor + 6 specialist agents, structured (Zod) outputs, task dependency graph, parallel waves | Implemented (rule-based agents; optional Gemini/OpenAI narrative adapter) |
| Independent verification (4 statuses, machine-readable reasons, evidence refs) | Implemented |
| Durable workflow: checkpoints, idempotency, retries, timeouts, cancel, lease, DLQ, compensation | Implemented (in-process; see limitations) |
| Concurrency safety | Row locks + partial unique indexes; tested with 10 parallel writers |
| Demo scenarios A–E | Executable from the Demo Lab and from tests |
| Python/FastAPI, Celery, Redis, LangGraph, Alembic, OpenTelemetry | **Not implemented** (platform constraint) — JSON logs and a generated SQL migration exist instead |

## Technology
Next.js 16 (App Router), React 19, Tailwind CSS 4, TanStack Query, React Hook Form + Zod, Recharts, Lucide, PostgreSQL, Drizzle ORM, Node `scrypt` password hashing.

## Setup
```bash
cp .env.example .env              # set DATABASE_URL
npm ci
npx drizzle-kit push --force      # or apply drizzle/0000_medflow_initial.sql
npm run build && npm run start    # or: npm run dev
```
Docker: `docker compose up --build` (app on :3000, Postgres included). The first request seeds the synthetic demo hospital unless `MEDFLOW_AUTO_SEED=false`.

### Environment variables
See `.env.example`: `DATABASE_URL`, `MEDFLOW_AUTO_SEED`, `MEDFLOW_DEMO_MODE`, `GEMINI_API_KEY`/`GEMINI_MODEL`, `OPENAI_API_KEY`/`OPENAI_MODEL`, optional token price overrides.

## Demo
Sign in at `/login` (demo accounts are listed on the page; shared password `medflow-demo`, synthetic only). Admin → **Demo Lab** runs scenarios A–E and shows observed steps. See [`DEMO.md`](DEMO.md).

## Testing
```bash
BASE_URL=http://127.0.0.1:3111 node --test tests/api.test.mjs   # API/authz/concurrency/workflows (47 tests)
BASE_URL=http://127.0.0.1:3111 node tests/eval.mjs              # agent evaluation metrics
node tests/e2e/smoke.mjs                                        # Playwright browser checks
```
Results from real runs are in [`TESTING.md`](TESTING.md).

## Screenshots
`docs/screenshots/` — dashboard (light/dark), beds, agent monitor, execution detail, analytics (captured by the Playwright run).

## Security boundaries & known limitations
See [`SECURITY.md`](SECURITY.md) and [`LIMITATIONS.md`](LIMITATIONS.md). Key ones: no durable external worker or Redis, in-memory rate limiting, agents are deterministic rule engines (LLM only writes untrusted narrative text), no formal security assessment.
