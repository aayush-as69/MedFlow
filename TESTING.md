# Testing

All numbers below come from actual runs in the development sandbox (production build served with `next start` on port 3111, PostgreSQL local). Re-run to refresh them.

## Commands
```bash
npm ci
npm run lint && npm run typecheck && npm test                 # static checks + unit tests (no server)
npm run db:migrate && npm run build
MEDFLOW_DEMO_MODE=true MEDFLOW_AUTO_SEED=true npx next start -p 3111 &
BASE_URL=http://127.0.0.1:3111 npm run test:api
sleep 61   # let the in-memory login rate-limit window reset between suites
BASE_URL=http://127.0.0.1:3111 npm run test:eval              # writes tests/eval-report.json
npx playwright install chromium
BASE_URL=http://127.0.0.1:3111 npm run test:e2e
```
Each server suite begins by resetting the demo hospital, so the server must run in demo mode. Because the login rate limiter is real, running suites back-to-back within a minute can produce 429s.

## CI
`.github/workflows/ci.yml` runs the same sequence on GitHub Actions for every push and pull request (Node 22, PostgreSQL 16 service, `MEDFLOW_DEMO_MODE` and `MEDFLOW_AUTO_SEED` set to `true`), including a check that `drizzle-kit generate` reports no schema drift and the Playwright smoke test. The numbers below are from local runs; see the repository's Actions tab for CI results.

## Results (last run, after the code-review fixes)
| Suite | Result |
|---|---|
| `npm ci` | pass (lock file committed) |
| `npm run lint` | 0 errors, 1 warning (React Compiler skips one react-hook-form component) |
| `npm run typecheck`, `npm run build` | pass |
| `npm test` (unit: settings limits, client address, intent routing, state machine) | **16 / 16 passed** |
| `npm run db:migrate` on an empty database; `drizzle-kit generate` reports no drift | pass |
| `tests/api.test.mjs` (node:test, 12 suites) | **59 / 59 passed** |
| `tests/eval.mjs` | **18 / 18 labelled workflows matched the expected outcome** |
| Docker image build and start (migrations, health, demo sign-in) | pass (built with the sandbox's proxy certificate added; the committed Dockerfile is unchanged by that) |
| `tests/e2e/smoke.mjs` (Playwright, Chromium) | **not run in this round**: the sandbox cannot download browsers. An earlier run passed 28/28; CI runs it on every push |

During development the suite found and I fixed: audit entity ids for successful reservations, HTTP status mapping for duplicate/not-found verification codes, and (via the evaluation) a staff-agent pre-screen that ignored the minimum-rest policy. The browser run also led to making the login form non-leaking if submitted before hydration.

## What the API tests cover
Authentication (bad credentials, cookie flags, CSRF header, security headers, parallel-guess lockout, spoofed X-Forwarded-For), settings limits and audit retention floor, manual approvals by a second user (202 then decide), RBAC (incl. audited denials, role-specific approvals), input validation, concurrency (scenario A + 10 parallel writers on one bed → exactly 1 commit, 9 conflicts), idempotency replay, eligibility/occupancy/capacity rules, staff overlap/qualification/supervisor approval, equipment maintenance/overlap/custody, discharge authorization/admin steps/transport/equipment, transfer transitions and approvals, workflow lifecycle (four-eyes, commit-time re-verification, human rejection, cancellation, retries, dead letter + resume, evidence-only analytics), scenarios B–E, tenant isolation and DB-level constraints (including the overlap exclusion constraints), expired bed holds, maintenance and transport state rules, checkout window, dashboard consistency.

## Agent evaluation (18 synthetic labelled cases, LLM provider = none)
| Metric | Value |
|---|---|
| Task completion rate (not FAILED/TIMED_OUT) | 100% |
| Outcome accuracy | 100% (18/18) |
| Verification rejection accuracy (invalid proposals rejected / escalated as expected) | 100% (10/10 invalid-proposal cases) |
| False acceptance rate | 0% |
| Recovery success rate (interrupted → resumed) | 100% (1/1) |
| Average execution latency | 50 ms |
| Cost per workflow | $0 (no LLM calls) |
| Human escalation frequency (awaiting approval / needs review / rejected) | 88.9% |

Caveat: small hand-labelled set whose cases were written alongside the rules; these are regression checks, not evidence of real-world accuracy. Cost and LLM behaviour are untested with live providers.

## Not covered
Load/performance tests, real LLM providers, multi-instance behaviour, screen-reader testing, process-kill recovery (interruption is simulated via fault injection).
