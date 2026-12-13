# Agents

All agents live in `src/server/agents.js`. They are **read-only analysers**: they query the database through a logged toolbox (`makeToolbox`) and return output validated by `agentOutputSchema` (agent, summary, confidence, uncertainty, findings with evidence refs, candidates with explanations, proposed actions). They cannot write operational state; their proposals are untrusted input to the verification engine.

| Agent | Reads | Produces |
|---|---|---|
| Bed Allocation | available beds, active reservations (expired holds are marked `EXPIRED` first) | ranked candidate beds, conflict warnings, `RESERVE_BED`. Constraints come only from the request's recorded requirement; if none is supplied it says so and confidence drops (verification then returns INSUFFICIENT_EVIDENCE) |
| Staff Coordination | shift, staff, qualifications, assigned shifts | pre-screened candidates (qualification, availability, overlap, minimum rest), `ASSIGN_STAFF` |
| Equipment Management | equipment, maintenance, reservations | available units, exclusions with reasons, `RESERVE_EQUIPMENT` |
| Transfer Coordination | transfer, approvals | missing prerequisites, delay findings, `ADVANCE_TRANSFER` or `CREATE_TRANSFER` |
| Discharge Logistics | discharge record, tasks | blockers, `COMPLETE_DISCHARGE_LOGISTICS` only when authorized and tasks done |
| Operations Intelligence | `computeMetrics` | findings each carrying evidence refs (counts/ids), capacity heuristic. Findings without evidence are dropped by `verifyEvidenceBackedFindings` |
| Supervisor | task outputs | interprets request (explicit kind, keyword score, or default `OPS_REVIEW`), plans tasks with dependencies (independent tasks run in parallel), consolidates, raises escalations for CRITICAL findings, requests approval |

Typical graph: `<primary>_analysis ∥ ops_context (∥ bed_capacity for transfers) → consolidate`; `OPS_REVIEW` is `ops_analysis → consolidate`. Each agent call has a 20-second timeout; a failing task is retried up to `workflow.max_attempts` times before the workflow fails and is dead-lettered.

## Request routing
`src/server/intent.js` maps a free-text request to a workflow kind when no `kind` is given. Each kind has a keyword list (discharge; transfer/handoff; equipment words such as ventilator, pump, wheelchair, monitor, infusion; staffing words such as staff, shift, roster, coverage, cover, nurse; bed/ward/admission). The kind with the most matching words wins; on a tie the more specific list wins (equipment and staffing outrank bed/ward) and confidence drops from 0.7 to 0.55. With no match the request becomes `OPS_REVIEW` (confidence 0.5). The module has no imports so it is unit-tested directly (`tests/unit/intent-and-workflow.test.mjs`).

## LLM use
`agent.llm_provider` = `none` (default) | `gemini` | `openai`. The adapter produces only a short narrative for the supervisor summary; it is sanitised, length-limited, labelled untrusted in the UI, and failure falls back to a template. Token/cost accounting is stored per execution. Not tested against live providers.

## Fault injection (demo/tests only)
`faults.proposalOverride` simulates a faulty agent proposal, `faults.failAgent` simulates agent errors, `faults.interruptAt` simulates a crash at `AFTER_PLANNING | AFTER_AGENT_TASKS | AFTER_COMMIT_WRITE`. Allowed only for `demo:manage` users in the demo hospital.
