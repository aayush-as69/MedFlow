# Agents

All agents live in `src/server/agents.js`. They are **read-only analysers**: they query the database through a logged toolbox (`makeToolbox`) and return output validated by `agentOutputSchema` (agent, summary, confidence, uncertainty, findings with evidence refs, candidates with explanations, proposed actions). They cannot write operational state; their proposals are untrusted input to the verification engine.

| Agent | Reads | Produces |
|---|---|---|
| Bed Allocation | available beds, active reservations | ranked candidate beds, conflict warnings, `RESERVE_BED`. Constraints come only from the request's recorded requirement; if none is supplied it says so and confidence drops (verification then returns INSUFFICIENT_EVIDENCE) |
| Staff Coordination | shift, staff, qualifications, assigned shifts | pre-screened candidates (qualification, availability, overlap, minimum rest), `ASSIGN_STAFF` |
| Equipment Management | equipment, maintenance, reservations | available units, exclusions with reasons, `RESERVE_EQUIPMENT` |
| Transfer Coordination | transfer, approvals | missing prerequisites, delay findings, `ADVANCE_TRANSFER` or `CREATE_TRANSFER` |
| Discharge Logistics | discharge record, tasks | blockers, `COMPLETE_DISCHARGE_LOGISTICS` only when authorized and tasks done |
| Operations Intelligence | `computeMetrics` | findings each carrying evidence refs (counts/ids), capacity heuristic. Findings without evidence are dropped by `verifyEvidenceBackedFindings` |
| Supervisor | task outputs | interprets request (explicit kind, keyword, or default), plans tasks with dependencies (independent tasks run in parallel), consolidates, raises escalations for CRITICAL findings, requests approval |

Typical graph: `<primary>_analysis ∥ ops_context (∥ bed_capacity for transfers) → consolidate`.

## LLM use
`agent.llm_provider` = `none` (default) | `gemini` | `openai`. The adapter produces only a short narrative for the supervisor summary; it is sanitised, length-limited, labelled untrusted in the UI, and failure falls back to a template. Token/cost accounting is stored per execution. Not tested against live providers.

## Fault injection (demo/tests only)
`faults.proposalOverride` simulates a faulty agent proposal, `faults.failAgent` simulates agent errors, `faults.interruptAt` simulates a crash at `AFTER_PLANNING | AFTER_AGENT_TASKS | AFTER_COMMIT_WRITE`. Allowed only for `demo:manage` users in the demo hospital.
