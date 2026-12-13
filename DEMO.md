# Demo

Demo mode is off by default. Start the app with `MEDFLOW_AUTO_SEED=true` and `MEDFLOW_DEMO_MODE=true` (the bundled `docker-compose.yml` sets both) to use it. With demo mode off, the sign-in page hides the demo accounts and the demo users cannot sign in, even if the demo hospital is still in the database.

Demo hospital `MFD-DEMO` ("SYNTHETIC DEMO DATA") is created on first request (6 wards, 68 beds (67 active), 14 staff, 29 equipment units, 6 transfers, 6 discharge cases, deliberate bottlenecks). No patient names or identifiers exist; cases use opaque references such as `DC-1004`. Admin → Demo Lab → *Reset demo data* recreates it deterministically (relative to the current time).

Accounts, one per role: admin@, beds@, nursing@, equipment@, transfers@, discharge@, auditor@`demo.medflow.test`. They share one synthetic demo password, which the sign-in page shows (with a click-to-fill button per role) only while demo mode is on.

## Scenarios (Demo Lab, or `POST /api/demo/scenarios/{A..E}`)
- **A – Double bed reservation:** two users reserve one bed concurrently → exactly one commit, the other gets a conflict (409), both attempts audited; the winner is released afterwards so the scenario is repeatable.
- **B – Equipment unavailable:** a faulty agent proposes `VNT-001` (maintenance) → verification `REJECTED` (`MAINTENANCE_RESTRICTION`), alternatives listed, no reservation.
- **C – Staff conflict:** agent proposes `STF-002` for an overlapping SURG-1 shift → `SHIFT_OVERLAP` with evidence; shift stays open; alert raised for human review.
- **D – Interrupted workflow:** crash after agent tasks and again right after the commit write; two concurrent recoveries (one is skipped by the lease); idempotency key prevents a duplicate transfer.
- **E – Discharge without authorization:** workflow and direct API both blocked with `NO_CLINICAL_AUTHORIZATION`, escalation created, case unchanged.

Suggested walkthrough: Command Center → Agent Execution → Start workflow (bed assignment, SURG-1, STANDARD) as the bed coordinator → open the execution (dependency graph, tools, verification) → sign in as admin and approve (four-eyes) → check Verification & Audit.
