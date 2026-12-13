# Architecture

## Layout
```
src/db/schema.js            Drizzle schema (32 tables); src/db/index.js lazy pg pool (needs DATABASE_URL)
src/server/router.js        Route table, CSRF, rate limit, auth, RBAC, JSON errors, request logging
src/server/handlers.js      All REST endpoints (see API.md)
src/server/core.js          Errors, audit, redaction, settings, scrypt, sessions, rate limiter, bed-hold expiry
src/server/constants.js     Permissions, roles, settings defaults and limits, workflow state machine
src/server/client-ip.js     Client address from X-Forwarded-For, honouring TRUST_PROXY
src/server/verification.js  Independent verification engine
src/server/commands.js      Transactional write services (lock → verify → write → audit), manual approval requests
src/server/agents.js        Specialist agents, output schema, supervisor planning
src/server/intent.js        Keyword routing of free-text requests to a workflow kind
src/server/workflow.js      Durable workflow engine, approval decisions, recovery sweep
src/server/llm.js           Optional Gemini/OpenAI narrative adapter with cost accounting
src/server/metrics.js       Dashboard/analytics queries
src/server/alerts.js        Alert scan (deduplicated notifications)
src/server/seed.js          Deterministic synthetic demo data
src/server/scenarios.js     Executable scenarios A–E
src/lib/client.js           Browser fetch wrapper (CSRF header, idempotency key), TanStack Query hooks, toasts
src/components/             App shell (permission-filtered navigation), providers, UI primitives
src/app/                    Next.js pages (JSX) — UI only, all data via /api
```
`src/app/api/[...path]/route.js` forwards every method to the router (Node.js runtime, always dynamic); `/api/health` is separate and checks the database with `select 1`. Security headers (CSP, HSTS in production, `nosniff`, `X-Frame-Options`, referrer and permissions policies) are set for every path in `next.config.mjs`.

## Write path
Every mutation (manual or agent-originated) goes through `commands.js`:
1. open transaction; 2. lock ward → bed (or equipment / shift+staff / transfer / discharge) rows `FOR UPDATE`; 3. call `verifyAction`; 4. persist the verification result; 5. if not committable, audit the block (and raise escalations where required) and return without writing; 6. otherwise write, audit and (equipment) run a post-write custody check that rolls back on failure. Unique-constraint violations (`23505`) are caught and reported as conflicts.

Manual actions that need a second person (bed assignment while `bed.require_assignment_approval` is on, shifts flagged for supervisor approval) do not write: the command records a pending `approval_requests` row and the API answers `202`. When a different user with the required permission approves it (`POST /api/approvals/:id/decide`), the action runs through the same command again, with the approval request as evidence.

## Workflow engine
States: `REQUESTED → PLANNING → AGENT_EXECUTION → VERIFICATION → AWAITING_APPROVAL → COMMITTING → COMPLETED`, plus `REJECTED, FAILED, CANCELLED, TIMED_OUT, NEEDS_REVIEW, RECOVERY_PENDING`. Transitions are validated against `WORKFLOW_TRANSITIONS` and applied with compare-and-set updates.
- **Checkpoints:** task rows, `checkpoint` JSON (plan, resume status, fired faults, committed actions) persisted after each step.
- **Lease:** `claim()` sets a 60-second `lease_until` (renewed while running); concurrent runners lose and skip (duplicate-execution prevention).
- **Idempotency:** unique `(hospital, idempotency_key)` on executions; commit actions use `execution:index` keys on reservations/transfers.
- **Retries/timeouts/cancel:** per-task retries with history (`workflow.max_attempts`), 20s agent timeout, execution timeout (`workflow.timeout_seconds`), cooperative cancellation.
- **Failure:** exhausted task retries → `FAILED`, dead-letter row, CRITICAL escalation; never advances silently. Manual resume resets failed tasks.
- **Compensation:** if a later action fails at commit, earlier reversible actions (bed/equipment reservations) are released.
- **Recovery:** `POST /api/agents/recover` resumes executions in `RECOVERY_PENDING`, and active executions idle for more than 15 seconds whose lease has expired. Nothing runs the sweep automatically (listing executions does not), so schedule it in production; `POST /api/agents/executions/:id/resume` resumes one execution.

## Tenant isolation
Every operational table carries `hospital_id`; every query filters by the caller's hospital; verification treats other-hospital IDs as "not found".
