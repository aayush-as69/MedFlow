# MedFlow

**Verified multi-agent hospital operations coordination.**

[![ci](https://github.com/aayush-as69/MedFlow/actions/workflows/ci.yml/badge.svg)](https://github.com/aayush-as69/MedFlow/actions/workflows/ci.yml)
![Next.js](https://img.shields.io/badge/Next.js-16.4.6-black?logo=nextdotjs)
![React](https://img.shields.io/badge/React-19.2.6-149eca?logo=react)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-13%2B-336791?logo=postgresql&logoColor=white)
![Drizzle ORM](https://img.shields.io/badge/Drizzle_ORM-0.45.2-c5f74f)
![Node.js](https://img.shields.io/badge/Node.js-22-5fa04e?logo=nodedotjs&logoColor=white)

MedFlow is an operations command center for hospital administrators, bed coordinators, nursing supervisors, equipment managers, transfer and discharge-logistics coordinators, and auditors. Specialist agents analyse live data and **propose** operational actions. A separate, deterministic **verification engine** re-checks every proposal against the database, and an authorized **human approves** before anything is committed.

> **Scope & safety.** MedFlow coordinates *operations* only. It never diagnoses, prescribes, authorizes clinical discharge or decides treatment. All shipped data is **synthetic**. No HIPAA, DPDP or other regulatory compliance is claimed (see [`SECURITY.md`](SECURITY.md), [`LIMITATIONS.md`](LIMITATIONS.md)).

> **Read this first — stack deviation.** The brief asked for Python/FastAPI, Celery, Redis, LangGraph, Alembic and OpenTelemetry. The platform this was built on runs **Next.js + PostgreSQL (Drizzle)** only, so the backend is implemented as **JavaScript route handlers inside Next.js** with a purpose-built workflow engine. Everything is JavaScript/JSX (no TypeScript sources; `tsconfig.json` exists only so `npm run typecheck` can check Next.js's generated route types). The full list of what was and was not delivered is in [`LIMITATIONS.md`](LIMITATIONS.md).

## Contents

- [Overview](#overview)
- [Features](#features)
- [Tech stack](#tech-stack)
- [Architecture](#architecture)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Scripts](#scripts)
- [API](#api)
- [Demo](#demo)
- [Testing and CI](#testing-and-ci)
- [Deployment](#deployment)
- [Project structure](#project-structure)
- [Documentation](#documentation)
- [Security boundaries and known limitations](#security-boundaries-and-known-limitations)

## Overview

Hospital operations run on spreadsheets, phone calls and disconnected tools. MedFlow answers operational questions in one place: which beds are eligible, which transfers are late, where shifts are uncovered, which equipment is usable, which clinician-authorized discharges are waiting on administrative steps, and which AI recommendations were independently verified.

Agents never write operational state. Every change, whether it comes from a person or from an agent workflow, goes through a transactional command that locks the affected rows, runs the verification engine, and writes and audits in one database transaction.

## Features

**Operations UI** (Next.js App Router, role-aware navigation, loading/empty/error states)
- Command Center dashboard, Bed Management, Staff Scheduling, Equipment, Transfers, Discharge Logistics
- Agent Execution monitor with dependency graph, tool calls, verification results and approvals
- Verification & Audit, Alerts & Escalations, Analytics (Recharts)
- Users & Roles and Configuration for administrators; Demo Lab for the synthetic demo hospital

**Agents and workflows**
- Supervisor plus six specialist agents (bed, staff, equipment, transfer, discharge, operations intelligence), all read-only, with Zod-validated structured output
- Task dependency graph with independent tasks run in parallel
- Free-text requests routed to a workflow kind by keyword scoring (`src/server/intent.js`)
- Optional Gemini/OpenAI adapter that only writes a short, untrusted narrative summary

**Verification and approvals**
- Independent, deterministic verification engine with four statuses (`VERIFIED`, `REJECTED`, `NEEDS_REVIEW`, `INSUFFICIENT_EVIDENCE`), machine-readable reason codes and evidence references
- Four-eyes human approval for agent workflows; manual actions that need sign-off (bed assignment, supervisor-approved shifts) return `202` and wait for a second user
- Commit-time re-verification inside the write transaction

**Durability and integrity**
- Workflow state machine with checkpoints, idempotency keys, retries, timeouts, cancellation, a DB lease, dead letters and compensation (in-process)
- Row locks, partial unique indexes and PostgreSQL exclusion constraints against double booking
- Expiring bed holds, optimistic `version` columns, tenant isolation by `hospital_id`

**Security**
- scrypt password hashing, hashed session tokens, httpOnly `SameSite=Strict` cookies, CSRF header + origin check
- Permission-based RBAC across 7 roles, audited denials, login lock-out, in-memory rate limiting
- CSP and other security headers (`next.config.mjs`), settings with enforced safe ranges

## Tech stack

| Layer | Technology |
|---|---|
| Framework | Next.js 16.4.6 (App Router, Node.js runtime route handlers) |
| UI | React 19.2.6, Tailwind CSS 4.1, TanStack Query 5, React Hook Form 7 + Zod 4, Recharts 3, Lucide icons |
| Data | PostgreSQL (13+, uses `btree_gist`), Drizzle ORM 0.45.2, `pg` 8.20, Drizzle Kit 0.31 migrations |
| Auth | Node `crypto` scrypt hashes, database-backed sessions |
| LLM (optional) | Gemini or OpenAI over HTTPS, narrative text only |
| Tooling | ESLint 9 (`eslint-config-next`), TypeScript 5.9 for generated route types, `node:test`, Playwright |
| Runtime | Node.js 22 (CI and Docker image) |

## Architecture

```mermaid
flowchart TD
  B["Browser<br/>Next.js App Router pages (JSX)<br/>TanStack Query, RHF + Zod, Recharts"]
  R["/api/[...path] router<br/>CSRF, rate limit, session auth, RBAC,<br/>Zod validation, JSON errors, request logs"]
  H["/api/health"]
  C["Commands<br/>row locks, verify, write, audit<br/>(one DB transaction)"]
  V["Verification engine<br/>independent, deterministic"]
  W["Workflow engine<br/>state machine, checkpoints, lease,<br/>retries, DLQ, approvals"]
  A["Supervisor + 6 read-only agents"]
  M["Metrics<br/>dashboard, analytics, Ops agent"]
  L["LLM adapter (optional)<br/>narrative only"]
  DB[("PostgreSQL<br/>32 tables")]

  B -->|"httpOnly session cookie + x-medflow-csrf"| R
  B --> H
  R --> C
  R --> W
  R --> M
  C --> V
  W --> A
  W --> V
  W --> C
  W -.-> L
  A --> M
  C --> DB
  V --> DB
  W --> DB
  A --> DB
  M --> DB
  H --> DB
```

Details: [`ARCHITECTURE.md`](ARCHITECTURE.md), [`AGENTS.md`](AGENTS.md), [`VERIFICATION.md`](VERIFICATION.md), [`DATABASE.md`](DATABASE.md).

### Feature status

| Area | Status |
|---|---|
| Command Center, Bed, Staff, Equipment, Transfer, Discharge, Agent Monitor, Verification & Audit, Alerts, Analytics, Users/Roles, Configuration | Implemented, backed by real APIs, with loading/empty/error states and role-based UI |
| Supervisor + 6 specialist agents, structured (Zod) outputs, task dependency graph, parallel waves | Implemented (rule-based agents; optional Gemini/OpenAI narrative adapter) |
| Independent verification (4 statuses, machine-readable reasons, evidence refs) | Implemented |
| Durable workflow: checkpoints, idempotency, retries, timeouts, cancel, lease, DLQ, compensation | Implemented (in-process; see limitations) |
| Concurrency safety | Row locks, partial unique indexes and exclusion constraints; the API tests run 10 parallel writers on one bed |
| Demo scenarios A–E | Executable from the Demo Lab and from tests |
| Python/FastAPI, Celery, Redis, LangGraph, Alembic, OpenTelemetry | **Not implemented** (platform constraint) — JSON logs and versioned Drizzle SQL migrations exist instead |

## Getting started

### Prerequisites

- Node.js 22 and npm
- PostgreSQL 13 or newer (or Docker)

### Run locally

```bash
git clone https://github.com/aayush-as69/MedFlow.git
cd MedFlow
cp .env.example .env        # set DATABASE_URL; for the demo set MEDFLOW_DEMO_MODE=true and MEDFLOW_AUTO_SEED=true
npm ci

# Drizzle Kit reads DATABASE_URL from the environment, so export it for the migration step
set -a; . ./.env; set +a
npm run db:migrate          # applies the versioned SQL migrations in ./drizzle

npm run dev                 # http://localhost:3000
# or a production build:
npm run build && npm run start
```

With `MEDFLOW_AUTO_SEED=true`, the synthetic demo hospital is created on the first request when the database holds no hospital. Without it there is no onboarding UI: create the first hospital and admin yourself (see [`DEPLOYMENT.md`](DEPLOYMENT.md)).

### Run with Docker

```bash
docker compose up --build   # app on http://localhost:3000, PostgreSQL 16 included
```

The compose file is a local demo stack: it turns on demo mode and auto-seeding, and the container runs `drizzle-kit migrate` before `npm run start`. Demo mode is off everywhere else unless set to exactly `true`.

## Configuration

All variables are read on the server only. Copy [`.env.example`](.env.example) to `.env` and fill in values there.

| Variable | Required | Purpose | Default in code |
|---|---|---|---|
| `DATABASE_URL` | Yes | PostgreSQL connection string (app and Drizzle Kit) | none (database calls fail without it) |
| `MEDFLOW_AUTO_SEED` | No | Seed the synthetic demo hospital (`MFD-DEMO`) on first request when no hospital exists | off unless exactly `true` |
| `MEDFLOW_DEMO_MODE` | No | Show the demo accounts on the sign-in page and allow demo users to sign in; enables Demo Lab operations | off unless exactly `true` |
| `TRUST_PROXY` | No | Number of trusted reverse proxies in front of the app, used to read the client address from `X-Forwarded-For` | `0` (clients connect directly) |
| `COOKIE_SECURE` | No | Set to `false` to allow non-`Secure` session cookies in a production build served over plain HTTP (testing only) | cookies are `Secure` over HTTPS and in production builds |
| `GEMINI_API_KEY` | No | Enables the Gemini narrative provider | unset |
| `GEMINI_MODEL` | No | Gemini model name | `gemini-2.0-flash` |
| `OPENAI_API_KEY` | No | Enables the OpenAI narrative provider | unset |
| `OPENAI_MODEL` | No | OpenAI model name | `gpt-4o-mini` |
| `GEMINI_COST_IN_PER_1K`, `GEMINI_COST_OUT_PER_1K` | No | Token price overrides (USD per 1K) for cost accounting | `0.0001`, `0.0004` |
| `OPENAI_COST_IN_PER_1K`, `OPENAI_COST_OUT_PER_1K` | No | Token price overrides (USD per 1K) for cost accounting | `0.00015`, `0.0006` |

The LLM provider itself is chosen in the app under **Configuration → `agent.llm_provider`** (`none` by default, `gemini` or `openai`). Never turn on demo mode or auto-seeding for a deployment that holds real data.

Test-only variables: `BASE_URL` (server under test, default `http://127.0.0.1:3111`) and `SHOTS_DIR` (Playwright screenshots, default `/tmp/medflow-shots`).

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Next.js dev server |
| `npm run build` / `npm run start` | Production build / serve it |
| `npm run lint` | ESLint |
| `npm run typecheck` | `next typegen && tsc --noEmit` (generated route types) |
| `npm run db:migrate` | Apply the versioned migrations in `drizzle/` |
| `npm run db:generate` | Generate a new migration after a schema change in `src/db/schema.js` |
| `npm run db:push` | `drizzle-kit push`; not used by Docker or CI, and never for a database with real data |
| `npm test` | Unit tests (`tests/unit/*.test.mjs`, no server needed) |
| `npm run test:api` | API/authz/concurrency/workflow tests against a running server |
| `npm run test:eval` | Agent evaluation suite; writes `tests/eval-report.json` |
| `npm run test:e2e` | Playwright browser smoke test |

## API

All endpoints live under `/api` and exchange JSON. Non-GET requests need the header `x-medflow-csrf: 1`; reservation, transfer and workflow creation accept an optional `Idempotency-Key`. Errors use `{ "error": { "code", "message", "details", "requestId" } }`. `GET /api/health` reports database status and is public.

Main groups: auth, dashboard, beds and reservations, staff and shifts, equipment, transfers, discharge, agents and executions, approvals, verification, audit, alerts, analytics, admin (users, roles, settings, retention) and demo. The full route and permission table is in [`API.md`](API.md).

## Demo

With demo mode on, sign in at `/login`. The page lists the synthetic demo accounts (one per role) and the shared demo password, and a click fills the form. As admin, **Demo Lab** runs scenarios A–E and shows the observed steps. See [`DEMO.md`](DEMO.md) for the data set, scenarios and a suggested walkthrough.

## Testing and CI

```bash
npm run lint && npm run typecheck && npm test   # static checks + unit tests (no server needed)

# Integration suites need a server in demo mode:
MEDFLOW_DEMO_MODE=true MEDFLOW_AUTO_SEED=true npx next start -p 3111 &
BASE_URL=http://127.0.0.1:3111 npm run test:api
sleep 61                                        # let the login rate-limit window reset
BASE_URL=http://127.0.0.1:3111 npm run test:eval
npx playwright install chromium
BASE_URL=http://127.0.0.1:3111 npm run test:e2e
```

Each server suite resets the demo hospital first. Results from recorded runs and what each suite covers are in [`TESTING.md`](TESTING.md).

GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs on every push and pull request against a PostgreSQL 16 service: `npm ci`, lint, typecheck, unit tests, `db:migrate`, a check that the migrations match the schema, build, then the API tests, the agent evaluation and the Playwright smoke test against `next start`.

## Deployment

The repository ships a multi-stage [`Dockerfile`](Dockerfile) (Node 22 Alpine, runs as `node`, health check on `/api/health`, applies migrations then starts) and a local demo [`docker-compose.yml`](docker-compose.yml). There is no hosting-provider config (no `render.yaml` or `vercel.json`).

For a real deployment: provide PostgreSQL 13+, apply schema changes only with `npm run db:migrate`, leave demo mode off, terminate TLS at a reverse proxy and set `TRUST_PROXY`, run a single instance (rate limiting is in-memory), and schedule `POST /api/agents/recover` and `POST /api/admin/retention/run`. The full checklist is in [`DEPLOYMENT.md`](DEPLOYMENT.md).

## Project structure

```text
.
├── src/
│   ├── app/
│   │   ├── (app)/              # Authenticated pages: dashboard, beds, staff, equipment, transfers,
│   │   │                       # discharge, agents, verification, alerts, analytics, admin, demo
│   │   ├── api/[...path]/      # Forwards every /api request to the router
│   │   ├── api/health/         # Health check (outside the router)
│   │   └── login/              # Sign-in page
│   ├── components/             # App shell, providers, UI primitives
│   ├── db/                     # Drizzle schema and lazy connection pool
│   ├── lib/client.js           # Browser API client, query hooks, toasts
│   └── server/                 # Router, handlers, commands, verification, workflow, agents,
│                               # intent routing, metrics, alerts, LLM adapter, seed, scenarios
├── drizzle/                    # Versioned SQL migrations and snapshots
├── tests/                      # unit/, api.test.mjs, eval.mjs (+ eval-report.json), e2e/smoke.mjs
├── .github/workflows/ci.yml
├── Dockerfile, docker-compose.yml
├── drizzle.config.js, next.config.mjs, eslint.config.mjs, tsconfig.json
└── *.md                        # Project documentation (see below)
```

## Documentation

| Document | Contents |
|---|---|
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | Code layout, write path, workflow engine, tenant isolation |
| [`AGENTS.md`](AGENTS.md) | The supervisor and specialist agents, intent routing, LLM use, fault injection |
| [`VERIFICATION.md`](VERIFICATION.md) | Verification statuses, rules per domain, approval handling |
| [`API.md`](API.md) | Endpoints, permissions, approval and error conventions |
| [`DATABASE.md`](DATABASE.md) | Schema, migrations, integrity and concurrency guarantees |
| [`DEMO.md`](DEMO.md) | Demo data, accounts, scenarios A–E, walkthrough |
| [`DEPLOYMENT.md`](DEPLOYMENT.md) | Docker, production checklist, migrating older databases, CI |
| [`SECURITY.md`](SECURITY.md) | Implemented controls and known gaps |
| [`TESTING.md`](TESTING.md) | Test commands, recorded results, evaluation metrics |
| [`LIMITATIONS.md`](LIMITATIONS.md) | Requested-but-not-delivered items and behavioural limits |

## Security boundaries and known limitations

See [`SECURITY.md`](SECURITY.md) and [`LIMITATIONS.md`](LIMITATIONS.md). Key ones: no durable external worker or Redis (recovery runs when `POST /api/agents/recover` is called), in-memory rate limiting, agents are deterministic rule engines (an LLM only writes untrusted narrative text), no formal security assessment.

Screenshots are not committed; `npm run test:e2e` writes dashboard, beds, agent monitor, execution and analytics screenshots to `SHOTS_DIR`.
