# Architecture

## Layout
```
src/db/schema.js            Drizzle schema (40 tables)
src/server/router.js        Route table, CSRF, rate limit, auth, RBAC, JSON errors, request logging
src/server/handlers.js      All REST endpoints (see API.md)
src/server/core.js          Errors, audit, redaction, settings, scrypt, sessions, rate limiter
src/server/verification.js  Independent verification engine
src/server/commands.js      Transactional write services (lock → verify → write → audit)
src/server/agents.js        Specialist agents, output schema, supervisor planning
src/server/workflow.js      Durable workflow engine
src/server/metrics.js       Dashboard/analytics queries
src/server/seed.js          Deterministic synthetic demo data
src/server/scenarios.js     Executable scenarios A–E
src/app/                    Next.js pages (JSX) — UI only, all data via /api
```
`src/app/api/[...path]/route.js` forwards every method to the router; `/api/health` is separate.

## Write path
Every mutation (manual or agent-originated) goes through `commands.js`:
1. open transaction; 2. lock ward → bed (or equipment / shift+staff / transfer / discharge) rows `FOR UPDATE`; 3. call `verifyAction`; 4. persist the verification result; 5. if not committable, audit the block (and raise escalations where required) and return without writing; 6. otherwise write, audit and (equipment) run a post-write custody check that rolls back on failure. Unique-constraint violations (`23505`) are caught and reported as conflicts.

## Workflow engine
States: `REQUESTED → PLANNING → AGENT_EXECUTION → VERIFICATION → AWAITING_APPROVAL → COMMITTING → COMPLETED`, plus `REJECTED, FAILED, CANCELLED, TIMED_OUT, NEEDS_REVIEW, RECOVERY_PENDING`. Transitions are validated against `WORKFLOW_TRANSITIONS` and applied with compare-and-set updates.
- **Checkpoints:** task rows, `checkpoint` JSON (plan, resume status, fired faults, committed actions) persisted after each step.
- **Lease:** `claim()` sets `lease_until`; concurrent runners lose and skip (duplicate-execution prevention).
- **Idempotency:** unique `(hospital, idempotency_key)` on executions; commit actions use `execution:index` keys on reservations/transfers.
- **Retries/timeouts/cancel:** per-task retries with history, 20s agent timeout, execution timeout, cooperative cancellation.
- **Failure:** exhausted task retries → `FAILED`, dead-letter row, CRITICAL escalation; never advances silently. Manual resume resets failed tasks.
- **Compensation:** if a later action fails at commit, earlier reversible actions (bed/equipment reservations) are released.
- **Recovery:** `RECOVERY_PENDING` or stale leases are resumed by the sweep.

## Tenant isolation
Every operational table carries `hospital_id`; every query filters by the caller's hospital; verification treats other-hospital IDs as "not found".
