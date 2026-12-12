# Testing

All numbers below come from actual runs in the development sandbox (production build served with `next start` on port 3111, PostgreSQL local). Re-run to refresh them.

## Commands
```bash
npx next typegen && npx tsc --noEmit && npm run build        # static checks
npx next start -p 3111 &
BASE_URL=http://127.0.0.1:3111 node --test --test-reporter=spec tests/api.test.mjs
sleep 61   # let the in-memory rate-limit window reset between suites
BASE_URL=http://127.0.0.1:3111 node tests/eval.mjs           # writes tests/eval-report.json
# browser checks (not a project dependency)
npm i -D playwright && npx playwright install chromium
BASE_URL=http://127.0.0.1:3111 node tests/e2e/smoke.mjs
```
Each suite begins by resetting the demo hospital. Because the login/IP rate limiter is real, running suites back-to-back within a minute can produce 429s.

## Results (last run)
| Suite | Result |
|---|---|
| `next typegen`, `tsc --noEmit`, `npm run build` | pass |
| `tests/api.test.mjs` (node:test, 9 suites) | **47 / 47 passed** |
| `tests/eval.mjs` | **18 / 18 labelled workflows matched the expected outcome** |
| `tests/e2e/smoke.mjs` (Playwright, Chromium) | **28 / 28 checks passed** (one assertion was corrected after a first run in which 27/28 passed; the failure was a bug in the test, not the app) |

During development the suite found and I fixed: audit entity ids for successful reservations, HTTP status mapping for duplicate/not-found verification codes, and (via the evaluation) a staff-agent pre-screen that ignored the minimum-rest policy. The browser run also led to making the login form non-leaking if submitted before hydration.

## What the API tests cover
Authentication (bad credentials, cookie flags, CSRF header), RBAC (incl. audited denials, role-specific approvals), input validation, concurrency (scenario A + 10 parallel writers on one bed → exactly 1 commit, 9 conflicts), idempotency replay, eligibility/occupancy/capacity rules, staff overlap/qualification/supervisor approval, equipment maintenance/overlap/custody, discharge authorization/admin steps/transport/equipment, transfer transitions and approvals, workflow lifecycle (four-eyes, commit-time re-verification, human rejection, cancellation, retries, dead letter + resume, evidence-only analytics), scenarios B–E, tenant isolation and DB-level constraints, dashboard consistency.

## Agent evaluation (18 synthetic labelled cases, LLM provider = none)
| Metric | Value |
|---|---|
| Task completion rate (not FAILED/TIMED_OUT) | 100% |
| Outcome accuracy | 100% (18/18) |
| Verification rejection accuracy (invalid proposals rejected / escalated as expected) | 100% (10/10 invalid-proposal cases) |
| False acceptance rate | 0% |
| Recovery success rate (interrupted → resumed) | 100% (1/1) |
| Average execution latency | 68 ms |
| Cost per workflow | $0 (no LLM calls) |
| Human escalation frequency (awaiting approval / needs review / rejected) | 88.9% |

Caveat: small hand-labelled set whose cases were written alongside the rules; these are regression checks, not evidence of real-world accuracy. Cost and LLM behaviour are untested with live providers.

## Not covered
Load/performance tests, real LLM providers, multi-instance behaviour, screen-reader testing, process-kill recovery (interruption is simulated via fault injection), the CI workflow on GitHub.
