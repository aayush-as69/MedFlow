# Verification engine

`src/server/verification.js` imports nothing from the agents. It re-reads authoritative rows and returns `{status, reasons[], evidence[]}`; each reason has `kind` (PASS, INFO, FAIL, REVIEW, MISSING), a stable `code`, a message and evidence references `{table, id, field, value}` taken from rows actually read.

Status precedence: any FAIL → `REJECTED`; else any MISSING → `INSUFFICIENT_EVIDENCE`; else any REVIEW → `NEEDS_REVIEW`; else `VERIFIED`. Results are stored in `verification_results` (also for rejected manual attempts).

## Rules
- **Bed:** exists in hospital; active; status AVAILABLE; no active assignment or live reservation (expired holds are marked `EXPIRED` under the ward lock and ignored); recorded eligibility (ward, bed type, isolation, monitoring); ward capacity limit (ward row locked); required approval (setting `bed.require_assignment_approval`).
- **Staff:** shift/staff exist; staff available; qualification recorded and unexpired at shift start; no overlap; minimum rest hours; max shift length; rolling 7-day hours (FAIL over limit, REVIEW ≥ warning ratio); supervisor approval where flagged.
- **Equipment:** exists; not retired/maintenance; no overlapping maintenance; no reservation overlap; not in use; checkout/return state checks; checkout only inside the reserved window (from 30 minutes before its start until its end, `OUTSIDE_RESERVATION_WINDOW` otherwise); post-write custody record check.
- **Transfer:** valid transition order; required approvals complete; receiving-unit acknowledgement before transit; receiving resource available; handoff record before completion; duplicate reference check on creation.
- **Discharge:** clinician authorization recorded (`AUTHORIZED` with reference and timestamp — otherwise halt with `NO_CLINICAL_AUTHORIZATION`); all admin tasks done; transport confirmed when required; equipment returned; completion acknowledgement by a user holding `discharge:complete`.
- **Analytics findings:** each must cite evidence or it is dropped.

## Approval handling
In a workflow, pre-approval verification marks approval as `APPROVAL_DEFERRED`. At commit, verification runs again **inside the transaction** with the real `approval_requests` row: it must be APPROVED and its decider must currently hold the required permission. Only a decided approval request counts as an approval; a bare user id is never accepted. A REJECTED verdict can never be overridden by approval; `NEEDS_REVIEW` proposals need an "enhanced review" approval; `INSUFFICIENT_EVIDENCE` stops the workflow for human review.

Manual actions use the same gate. When verification holds a manual bed assignment or supervisor-flagged shift back only for a missing approval (`APPROVAL_MISSING`, `SUPERVISOR_APPROVAL_REQUIRED`), the command opens a pending approval request instead of rejecting it. Once a different user with the required permission approves, the action is verified again at commit with that approval request as evidence, so an approval granted before the state changed cannot force the change; a failed commit raises an alert.
