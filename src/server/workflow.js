// Durable workflow engine for supervisor-coordinated agent executions.
// REQUESTED → PLANNING → AGENT_EXECUTION → VERIFICATION → AWAITING_APPROVAL → COMMITTING → COMPLETED
// State, task graph and checkpoints are persisted after every step; a lease prevents duplicate execution.
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "../db";
import { agentExecutions, agentMessages, agentTasks, approvalRequests, deadLetters, hospitals, verificationResults } from "../db/schema";
import { AGENTS, AGENT_META, agentInputFor, agentOutputSchema, interpretRequest, makeToolbox, planTasks } from "./agents";
import { ApiError, audit, getSettings, notFound, raiseNotification, userHasPermission } from "./core";
import { ACTIVE_STATES, TERMINAL_STATES, WORKFLOW_KINDS, WORKFLOW_TRANSITIONS } from "./constants";
import { narrate } from "./llm";
import {
  advanceTransfer, assignBed, assignStaff, cancelEquipmentReservation, completeDischargeLogistics, createTransfer, releaseReservation, reserveBed, reserveEquipment,
} from "./commands";
import { APPROVAL_PERMISSION, recordVerification, verifyAction, verifyEvidenceBackedFindings } from "./verification";

class Interrupt extends Error {}
class TaskFailure extends Error {}
class Concurrent extends Error {}

const LEASE_SECONDS = 60;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms))]);

async function load(id) {
  const [ex] = await db.select().from(agentExecutions).where(eq(agentExecutions.id, id));
  return ex;
}

async function cas(ex, to, extra = {}) {
  const from = ex.status;
  if (!WORKFLOW_TRANSITIONS[from]?.includes(to)) throw new Error(`Illegal workflow transition ${from} → ${to}`);
  const terminal = TERMINAL_STATES.includes(to);
  const rows = await db
    .update(agentExecutions)
    .set({ status: to, updatedAt: new Date(), ...(terminal ? { finishedAt: new Date() } : {}), ...extra })
    .where(and(eq(agentExecutions.id, ex.id), eq(agentExecutions.status, from)))
    .returning();
  if (!rows.length) throw new Concurrent(`Execution ${ex.id} changed concurrently (expected ${from})`);
  return rows[0];
}

async function patchCheckpoint(id, patch) {
  await db.update(agentExecutions).set({ checkpoint: sql`${agentExecutions.checkpoint} || ${JSON.stringify(patch)}::jsonb`, updatedAt: new Date() }).where(eq(agentExecutions.id, id));
}

async function message(ex, taskId, from, to, type, payload) {
  await db.insert(agentMessages).values({ executionId: ex.id, taskId: taskId ?? null, fromAgent: from, toAgent: to, messageType: type, payload });
}

/* ------------------------------------------------------------------- start */
export async function startWorkflow(ctx, { kind, requestText = "", params = {}, idempotencyKey, faults }) {
  const [hospital] = await db.select().from(hospitals).where(eq(hospitals.id, ctx.hospitalId));
  if (faults && (!hospital?.isDemo || !ctx.user?.permissions?.includes("demo:manage"))) {
    throw new ApiError(403, "FAULT_INJECTION_FORBIDDEN", "Fault injection is only available to demo administrators in the demo hospital");
  }
  const interp = interpretRequest(kind, requestText);
  if (!WORKFLOW_KINDS.includes(interp.kind)) throw new ApiError(400, "VALIDATION_ERROR", "Unknown workflow kind");
  const s = await getSettings(ctx.hospitalId);
  const key = idempotencyKey || crypto.randomUUID();
  const inserted = await db
    .insert(agentExecutions)
    .values({
      hospitalId: ctx.hospitalId, kind: interp.kind, requestText: String(requestText).slice(0, 1000), params: { ...params, ...(faults ? { faults } : {}) },
      idempotencyKey: key, requestedBy: ctx.userId, maxAttempts: s["workflow.max_attempts"] + 1,
      timeoutAt: new Date(Date.now() + s["workflow.timeout_seconds"] * 1000), llmProvider: s["agent.llm_provider"],
      checkpoint: { interpretation: interp, faultsFired: [] },
    })
    .onConflictDoNothing()
    .returning();
  if (!inserted.length) {
    const [existing] = await db.select().from(agentExecutions).where(and(eq(agentExecutions.hospitalId, ctx.hospitalId), eq(agentExecutions.idempotencyKey, key)));
    await audit(null, ctx, { action: "workflow.duplicate_request", entityType: "agent_execution", entityId: existing.id, outcome: "CONFLICT", details: { idempotencyKey: key } });
    return { execution: existing, duplicate: true };
  }
  const ex = inserted[0];
  await audit(null, ctx, { action: "workflow.start", entityType: "agent_execution", entityId: ex.id, details: { kind: ex.kind, interpretation: interp } });
  await message(ex, null, "user", "supervisor", "REQUEST", { kind: ex.kind, requestText: ex.requestText, params: { ...params, faults: faults ? "[injected]" : undefined } });
  await runExecution(ex.id, ctx);
  return { execution: await load(ex.id), duplicate: false };
}

/* ----------------------------------------------------------------- running */
async function claim(id) {
  const rows = await db
    .update(agentExecutions)
    .set({ leaseUntil: new Date(Date.now() + LEASE_SECONDS * 1000), startedAt: sql`coalesce(${agentExecutions.startedAt}, now())`, updatedAt: new Date() })
    .where(and(eq(agentExecutions.id, id), inArray(agentExecutions.status, [...ACTIVE_STATES, "RECOVERY_PENDING"]), or(isNull(agentExecutions.leaseUntil), lt(agentExecutions.leaseUntil, new Date()))))
    .returning();
  return rows[0] ?? null;
}

export async function runExecution(id, ctx) {
  const claimed = await claim(id);
  if (!claimed) return { skipped: true, reason: "not runnable or leased by another worker" };
  try {
    await drive(id, ctx);
    return { skipped: false };
  } catch (e) {
    const ex = await load(id);
    if (e instanceof Interrupt) {
      if (ACTIVE_STATES.includes(ex.status)) await cas(ex, "RECOVERY_PENDING", { checkpoint: sql`${agentExecutions.checkpoint} || ${JSON.stringify({ resumeStatus: ex.status, interruptedAt: new Date().toISOString() })}::jsonb`, error: "Interrupted (simulated process failure)" });
      return { skipped: false, interrupted: true };
    }
    if (e instanceof Concurrent) return { skipped: false, concurrent: true };
    if (e instanceof TaskFailure) {
      await failExecution(ex, e.message);
      return { skipped: false, failed: true };
    }
    // Unexpected error: bounded workflow-level retries, then dead-letter.
    const attempt = ex.attempt + 1;
    if (attempt >= ex.maxAttempts) await failExecution(ex, String(e.message ?? e), attempt);
    else if (ACTIVE_STATES.includes(ex.status)) await cas(ex, "RECOVERY_PENDING", { attempt, error: String(e.message ?? e).slice(0, 500), checkpoint: sql`${agentExecutions.checkpoint} || ${JSON.stringify({ resumeStatus: ex.status })}::jsonb` });
    return { skipped: false, error: String(e.message ?? e) };
  } finally {
    await db.update(agentExecutions).set({ leaseUntil: null }).where(eq(agentExecutions.id, id));
  }
}

async function failExecution(ex, reason, attempt) {
  const fresh = await load(ex.id);
  if (!WORKFLOW_TRANSITIONS[fresh.status]?.includes("FAILED")) return;
  await cas(fresh, "FAILED", { error: reason.slice(0, 500), deadLettered: true, ...(attempt ? { attempt } : {}) });
  await db.insert(deadLetters).values({ hospitalId: ex.hospitalId, executionId: ex.id, reason: reason.slice(0, 500), payload: { kind: ex.kind, status: fresh.status, checkpoint: fresh.checkpoint } });
  await raiseNotification(db, ex.hospitalId, { kind: "ESCALATION", severity: "CRITICAL", category: "WORKFLOW", title: `Workflow ${ex.kind} failed and was dead-lettered`, body: reason.slice(0, 300), entityType: "agent_execution", entityId: ex.id, dedupeKey: `wf-fail:${ex.id}` });
  await audit(db, { hospitalId: ex.hospitalId }, { action: "workflow.failed", entityType: "agent_execution", entityId: ex.id, outcome: "ERROR", details: { reason } });
}

function shouldFire(ex, point) {
  const faults = ex.params?.faults;
  const fired = ex.checkpoint?.faultsFired ?? [];
  return !!faults?.interruptAt?.includes?.(point) && !fired.includes(point);
}
async function maybeInterrupt(ex, point) {
  if (!shouldFire(ex, point)) return;
  await patchCheckpoint(ex.id, { faultsFired: [...(ex.checkpoint?.faultsFired ?? []), point] });
  throw new Interrupt(point);
}

async function drive(id, ctx) {
  for (let guard = 0; guard < 25; guard++) {
    let ex = await load(id);
    if (!ex) return;
    if (ex.cancelRequested && ACTIVE_STATES.includes(ex.status)) {
      await cas(ex, "CANCELLED", { error: "Cancelled by user" });
      return;
    }
    if (ex.timeoutAt && ex.timeoutAt < new Date() && ACTIVE_STATES.includes(ex.status) && WORKFLOW_TRANSITIONS[ex.status]?.includes("TIMED_OUT")) {
      ex = await cas(ex, "TIMED_OUT", { error: "Execution timeout exceeded" });
      await raiseNotification(db, ex.hospitalId, { kind: "ALERT", severity: "WARNING", category: "WORKFLOW", title: `Workflow ${ex.kind} timed out`, entityType: "agent_execution", entityId: ex.id, dedupeKey: `wf-timeout:${ex.id}` });
      return;
    }
    switch (ex.status) {
      case "RECOVERY_PENDING": {
        const to = ex.checkpoint?.resumeStatus && ex.checkpoint.resumeStatus !== "RECOVERY_PENDING" ? ex.checkpoint.resumeStatus : "PLANNING";
        await audit(db, { hospitalId: ex.hospitalId }, { action: "workflow.recover", entityType: "agent_execution", entityId: ex.id, details: { resumeAt: to } });
        await cas(ex, to, { error: null });
        continue;
      }
      case "REQUESTED":
        await cas(ex, "PLANNING");
        continue;
      case "PLANNING":
        await planStage(ex);
        await maybeInterrupt(ex, "AFTER_PLANNING");
        await cas(ex, "AGENT_EXECUTION");
        continue;
      case "AGENT_EXECUTION":
        await agentStage(ex);
        await maybeInterrupt(ex, "AFTER_AGENT_TASKS");
        await cas(ex, "VERIFICATION");
        continue;
      case "VERIFICATION":
        await verificationStage(ex);
        return;
      case "COMMITTING":
        await commitStage(ex);
        return;
      default:
        return;
    }
  }
}

/* ---------------------------------------------------------------- planning */
async function planStage(ex) {
  const plan = planTasks(ex.kind);
  for (const t of plan) {
    await db.insert(agentTasks).values({ executionId: ex.id, hospitalId: ex.hospitalId, agentKey: t.agentKey, taskKey: t.taskKey, dependsOn: t.dependsOn, input: t.agentKey === "supervisor" ? {} : { params: { ...ex.params, faults: undefined } } }).onConflictDoNothing();
  }
  await message(ex, null, "supervisor", "all", "PLAN", { tasks: plan });
  await patchCheckpoint(ex.id, { plan, plannedAt: new Date().toISOString() });
}

/* --------------------------------------------------------------- execution */
async function agentStage(ex) {
  const settings = await getSettings(ex.hospitalId);
  const taskAttempts = settings["workflow.max_attempts"];
  for (let wave = 0; wave < 10; wave++) {
    const tasks = await db.select().from(agentTasks).where(eq(agentTasks.executionId, ex.id)).orderBy(asc(agentTasks.createdAt));
    const done = new Set(tasks.filter((t) => t.status === "SUCCEEDED").map((t) => t.taskKey));
    const pending = tasks.filter((t) => t.status !== "SUCCEEDED");
    if (!pending.length) return;
    const runnable = pending.filter((t) => t.dependsOn.every((d) => done.has(d)));
    if (!runnable.length) throw new TaskFailure("Task graph deadlock: unmet dependencies");
    await db.update(agentExecutions).set({ leaseUntil: new Date(Date.now() + LEASE_SECONDS * 1000) }).where(eq(agentExecutions.id, ex.id));
    const results = await Promise.allSettled(runnable.map((t) => runTask(ex, t, tasks, taskAttempts)));
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw failed.reason instanceof TaskFailure ? failed.reason : new TaskFailure(String(failed.reason?.message ?? failed.reason));
  }
}

async function runTask(ex, task, allTasks, maxAttempts) {
  const faults = ex.params?.faults;
  const firedFaults = ex.checkpoint?.faultsFired ?? [];
  let attempt = task.attempts;
  const retryHistory = [...(task.retryHistory ?? [])];
  while (attempt < maxAttempts + 1) {
    attempt += 1;
    const started = Date.now();
    await db.update(agentTasks).set({ status: "RUNNING", attempts: attempt, startedAt: new Date(), error: null }).where(eq(agentTasks.id, task.id));
    const tools = makeToolbox();
    try {
      if (faults?.failAgent?.agentKey === task.agentKey && !firedFaults.includes("failAgent") && attempt <= (faults.failAgent.times ?? 1)) throw new Error("Injected agent failure (fault injection)");
      let output;
      if (task.agentKey === "supervisor") output = await consolidate(ex, allTasks);
      else {
        const input = agentInputFor(task, ex.kind, { ...ex.params, faults: undefined });
        const raw = await withTimeout(AGENTS[task.agentKey]({ hospitalId: ex.hospitalId, params: input, faults: task.agentKey === allTasks[0].agentKey ? faults : undefined }, tools), 20_000, task.agentKey);
        const parsed = agentOutputSchema.safeParse(raw);
        if (!parsed.success) throw new Error(`Agent output failed schema validation: ${parsed.error.issues[0]?.message}`);
        output = parsed.data;
      }
      await db.update(agentTasks).set({ status: "SUCCEEDED", output, toolCalls: tools.calls, attempts: attempt, retryHistory, durationMs: Date.now() - started, finishedAt: new Date() }).where(eq(agentTasks.id, task.id));
      await message(ex, task.id, task.agentKey, "supervisor", "RESULT", { summary: output.summary, confidence: output.confidence ?? null, findings: output.findings?.length ?? 0, proposedActions: output.proposedActions?.length ?? 0 });
      return;
    } catch (e) {
      retryHistory.push({ attempt, error: String(e.message ?? e).slice(0, 300), at: new Date().toISOString(), willRetry: attempt < maxAttempts + 1 });
      const last = attempt >= maxAttempts + 1;
      await db.update(agentTasks).set({ status: last ? "FAILED" : "PENDING", error: String(e.message ?? e).slice(0, 300), retryHistory, toolCalls: tools.calls, attempts: attempt, durationMs: Date.now() - started }).where(eq(agentTasks.id, task.id));
      await message(ex, task.id, task.agentKey, "supervisor", last ? "FAILURE" : "RETRY", { attempt, error: String(e.message ?? e).slice(0, 200) });
      if (last) throw new TaskFailure(`Agent ${task.agentKey} failed after ${attempt} attempt(s): ${String(e.message ?? e).slice(0, 200)}`);
      await sleep(80 * attempt);
    }
  }
}

async function consolidate(ex, allTasks) {
  const fresh = await db.select().from(agentTasks).where(eq(agentTasks.executionId, ex.id)).orderBy(asc(agentTasks.createdAt));
  const primary = fresh[0];
  const outputs = fresh.filter((t) => t.agentKey !== "supervisor" && t.output).map((t) => ({ taskKey: t.taskKey, agent: t.agentKey, output: t.output }));
  const prim = primary?.output ?? { proposedActions: [], candidates: [], findings: [], summary: "" };
  const findings = outputs.flatMap((o) => o.output.findings.map((f) => ({ ...f, source: o.agent })));
  for (const f of findings.filter((x) => x.severity === "CRITICAL")) {
    await raiseNotification(db, ex.hospitalId, { kind: "ESCALATION", severity: "CRITICAL", category: ex.kind, title: f.message.slice(0, 200), body: `Raised by ${AGENT_META[f.source]?.name ?? f.source} in workflow ${ex.id}`, entityType: "agent_execution", entityId: ex.id, dedupeKey: `finding:${f.code}:${f.evidence?.[0]?.id ?? "-"}` });
  }
  const s = await getSettings(ex.hospitalId);
  const fallback = outputs.map((o) => `${AGENT_META[o.agent]?.name}: ${o.output.summary}`).join(" ");
  const nar = await narrate(s["agent.llm_provider"], { kind: ex.kind, summaries: outputs.map((o) => o.output.summary), findings: findings.slice(0, 10).map((f) => f.message) }, fallback);
  if (nar.tokensIn || nar.tokensOut) await db.update(agentExecutions).set({ tokensIn: sql`${agentExecutions.tokensIn} + ${nar.tokensIn}`, tokensOut: sql`${agentExecutions.tokensOut} + ${nar.tokensOut}`, costUsd: sql`${agentExecutions.costUsd} + ${nar.costUsd}` }).where(eq(agentExecutions.id, ex.id));
  return {
    agent: "supervisor", summary: nar.text, narrativeSource: nar.fallback ? "deterministic-template" : nar.provider, narrativeUntrusted: true,
    proposedActions: prim.proposedActions ?? [], alternatives: prim.candidates ?? [], findings, subtaskCount: outputs.length,
  };
}

/* ------------------------------------------------------------ verification */
async function verificationStage(ex) {
  const [cons] = await db.select().from(agentTasks).where(and(eq(agentTasks.executionId, ex.id), eq(agentTasks.taskKey, "consolidate")));
  const out = cons?.output ?? { proposedActions: [], findings: [], alternatives: [] };
  const actions = out.proposedActions ?? [];
  const settings = await getSettings(ex.hospitalId);
  const existing = await db.select().from(verificationResults).where(and(eq(verificationResults.executionId, ex.id), eq(verificationResults.phase, "PRE_APPROVAL")));

  if (!actions.length) {
    let evidenceCheck = null;
    if (ex.kind === "OPS_REVIEW" && !existing.length) {
      const { accepted, rejected } = verifyEvidenceBackedFindings(out.findings.filter((f) => f.source === "ops_agent"));
      const verified = { category: "ANALYTICS", subjectType: "ops_findings", subjectId: ex.id, report: { toJSON: () => ({ status: rejected.length ? "NEEDS_REVIEW" : "VERIFIED", reasons: [{ kind: rejected.length ? "REVIEW" : "PASS", code: "EVIDENCE_REQUIRED", message: `${accepted.length} finding(s) cite database evidence; ${rejected.length} unsupported finding(s) dropped`, evidence: [] }], evidence: accepted.flatMap((f) => f.evidence).slice(0, 50) }) } };
      await recordVerification(db, { hospitalId: ex.hospitalId, executionId: ex.id, source: "AGENT", action: { type: "EVIDENCE_CHECK", params: {} }, verified });
      evidenceCheck = { accepted: accepted.length, dropped: rejected.length };
    }
    const blockers = out.findings.filter((f) => f.severity !== "INFO");
    await cas(ex, "COMPLETED", { result: { outcome: ex.kind === "OPS_REVIEW" ? "ANALYSIS_COMPLETE" : "NO_ACTION_PROPOSED", summary: out.summary, findings: out.findings, alternatives: out.alternatives, evidenceCheck, openItems: blockers.length } });
    await audit(db, { hospitalId: ex.hospitalId }, { action: "workflow.completed", entityType: "agent_execution", entityId: ex.id, details: { outcome: ex.kind === "OPS_REVIEW" ? "analysis" : "no_action" } });
    return;
  }

  const results = [];
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    const prior = existing.find((v) => v.proposal?.index === i);
    if (prior) { results.push({ row: prior, action: a }); continue; }
    const verified = await verifyAction(db, ex.hospitalId, a, { approval: { deferred: true }, approvalRequired: true, requireConstraints: true, idempotencyKey: `${ex.id}:${i}` });
    if (a.confidence < settings["workflow.min_confidence"]) verified.report.review("LOW_AGENT_CONFIDENCE", `Agent confidence ${a.confidence} is below threshold ${settings["workflow.min_confidence"]}`);
    const row = await recordVerification(db, { hospitalId: ex.hospitalId, executionId: ex.id, source: "AGENT", phase: "PRE_APPROVAL", action: { ...a, index: i }, verified });
    results.push({ row, action: a });
    await message(ex, null, "verification-engine", "supervisor", "VERIFICATION_RESULT", { actionType: a.type, status: row.status, verificationId: row.id });
  }
  const statuses = results.map((r) => r.row.status);
  const alternatives = out.alternatives ?? [];
  if (statuses.includes("REJECTED")) {
    const rejectedRows = results.filter((r) => r.row.status === "REJECTED");
    const codes = rejectedRows.flatMap((r) => r.row.reasons.filter((x) => x.kind === "FAIL").map((x) => x.code));
    const proposedIds = rejectedRows.map((r) => r.action.params?.bedId ?? r.action.params?.equipmentId ?? r.action.params?.staffId).filter(Boolean);
    await cas(ex, "REJECTED", { result: { outcome: "REJECTED_BY_VERIFICATION", codes, verificationIds: rejectedRows.map((r) => r.row.id), alternatives: alternatives.filter((c) => !proposedIds.includes(c.id)).slice(0, 5), humanReviewAvailable: true } });
    const dischargeBlocked = codes.includes("NO_CLINICAL_AUTHORIZATION");
    await raiseNotification(db, ex.hospitalId, {
      kind: dischargeBlocked ? "ESCALATION" : "ALERT", severity: dischargeBlocked ? "CRITICAL" : "WARNING", category: ex.kind,
      title: dischargeBlocked ? "Discharge logistics completion blocked: no clinician authorization" : `Agent proposal rejected by verification (${codes.slice(0, 2).join(", ")})`,
      body: `Workflow ${ex.id} was stopped. Review the verification evidence in the Execution Monitor.`, entityType: "agent_execution", entityId: ex.id, dedupeKey: `wf-reject:${ex.id}`,
    });
    await audit(db, { hospitalId: ex.hospitalId }, { action: "workflow.rejected", entityType: "agent_execution", entityId: ex.id, outcome: "REJECTED", details: { codes } });
    return;
  }
  if (statuses.includes("INSUFFICIENT_EVIDENCE")) {
    await cas(ex, "NEEDS_REVIEW", { result: { outcome: "INSUFFICIENT_EVIDENCE", verificationIds: results.map((r) => r.row.id), humanReviewAvailable: true } });
    await raiseNotification(db, ex.hospitalId, { kind: "ESCALATION", severity: "WARNING", category: ex.kind, title: "Verification found insufficient evidence for an agent proposal", body: `Workflow ${ex.id} requires human review before any action is taken.`, entityType: "agent_execution", entityId: ex.id, dedupeKey: `wf-review:${ex.id}` });
    return;
  }
  await db.transaction(async (tx) => {
    for (let i = 0; i < results.length; i++) {
      const { row, action } = results[i];
      await tx.insert(approvalRequests).values({ hospitalId: ex.hospitalId, executionId: ex.id, verificationId: row.id, actionIndex: i, actionType: action.type, proposedAction: action, requiredPermission: APPROVAL_PERMISSION[action.type], needsEnhancedReview: row.status === "NEEDS_REVIEW", requestedBy: ex.requestedBy }).onConflictDoNothing();
    }
    await cas(ex, "AWAITING_APPROVAL", { result: { outcome: "AWAITING_APPROVAL", verificationIds: results.map((r) => r.row.id) } });
  });
  await audit(db, { hospitalId: ex.hospitalId }, { action: "workflow.awaiting_approval", entityType: "agent_execution", entityId: ex.id, details: { actions: actions.map((a) => a.type) } });
}

/* ---------------------------------------------------------------- approvals */
export async function decideApproval(ctx, approvalId, { decision, note }) {
  const [a] = await db.select().from(approvalRequests).where(and(eq(approvalRequests.id, approvalId), eq(approvalRequests.hospitalId, ctx.hospitalId)));
  if (!a) throw notFound("Approval request");
  if (a.status !== "PENDING") throw new ApiError(409, "ALREADY_DECIDED", `Approval is already ${a.status}`);
  if (!(await userHasPermission(db, ctx.userId, a.requiredPermission))) {
    await audit(db, ctx, { action: "approval.denied", entityType: "approval_request", entityId: a.id, outcome: "DENIED", details: { required: a.requiredPermission } });
    throw new ApiError(403, "FORBIDDEN", `Deciding this approval requires ${a.requiredPermission}`);
  }
  const settings = await getSettings(ctx.hospitalId);
  const manual = !a.executionId;
  // Manual approval requests exist only to get a second person's sign-off, so four-eyes always applies to them.
  if ((manual || settings["workflow.four_eyes"]) && a.requestedBy && a.requestedBy === ctx.userId) {
    await audit(db, ctx, { action: "approval.denied", entityType: "approval_request", entityId: a.id, outcome: "DENIED", details: { reason: "four_eyes" } });
    throw new ApiError(403, "FOUR_EYES_REQUIRED", "The requester cannot approve their own workflow (four-eyes principle)");
  }
  const upd = await db
    .update(approvalRequests)
    .set({ status: decision, decidedBy: ctx.userId, decidedAt: new Date(), decisionNote: note ?? null, updatedAt: new Date() })
    .where(and(eq(approvalRequests.id, a.id), eq(approvalRequests.status, "PENDING")))
    .returning();
  if (!upd.length) throw new ApiError(409, "ALREADY_DECIDED", "Approval was decided concurrently");
  await audit(db, ctx, { action: `approval.${decision.toLowerCase()}`, entityType: "approval_request", entityId: a.id, details: { executionId: a.executionId, actionType: a.actionType, note } });
  if (manual) return { approval: upd[0], commit: decision === "APPROVED" ? await commitManualApproval(upd[0]) : null };
  const ex = await load(a.executionId);
  if (ex.status !== "AWAITING_APPROVAL") return { approval: upd[0], execution: ex };
  if (decision === "REJECTED") {
    await db.update(approvalRequests).set({ status: "EXPIRED", updatedAt: new Date() }).where(and(eq(approvalRequests.executionId, ex.id), eq(approvalRequests.status, "PENDING")));
    await cas(ex, "REJECTED", { result: { ...(ex.result ?? {}), outcome: "REJECTED_BY_HUMAN", decidedBy: ctx.userId, note: note ?? null } });
    return { approval: upd[0], execution: await load(ex.id) };
  }
  const all = await db.select().from(approvalRequests).where(eq(approvalRequests.executionId, ex.id));
  if (all.every((x) => x.status === "APPROVED")) {
    await cas(ex, "COMMITTING", { timeoutAt: new Date(Date.now() + settings["workflow.timeout_seconds"] * 1000) });
    await runExecution(ex.id, ctx);
  }
  return { approval: upd[0], execution: await load(ex.id) };
}

// Commits a manual action once a different, authorised user approved it. The action is verified again at commit
// time with the approval request as evidence, so a stale approval cannot force a change.
async function commitManualApproval(ap) {
  const p = ap.proposedAction?.params ?? {};
  const cctx = { hospitalId: ap.hospitalId, userId: ap.requestedBy, actorLabel: `manual action approved by ${ap.decidedBy?.slice(0, 8)}`, source: "MANUAL", phase: "COMMIT" };
  const approval = { approvalRequestId: ap.id };
  let r;
  switch (ap.actionType) {
    case "ASSIGN_BED": r = await assignBed(cctx, { reservationId: p.reservationId, approval, approvalRequired: false }); break;
    case "ASSIGN_STAFF": r = await assignStaff(cctx, { shiftId: p.shiftId, staffId: p.staffId, approval, approvalRequired: false }); break;
    default: r = { ok: false, status: "REJECTED", codes: ["UNKNOWN_ACTION"] };
  }
  if (!r.ok) {
    await raiseNotification(db, ap.hospitalId, { kind: "ALERT", severity: "WARNING", category: "APPROVAL", title: `Approved ${ap.actionType} not committed: ${(r.codes ?? []).slice(0, 2).join(", ")}`, body: "Commit-time verification failed after approval (state changed since the request).", entityType: "approval_request", entityId: ap.id, dedupeKey: `manual-commit-reject:${ap.id}` });
  }
  return { ok: r.ok, status: r.status, codes: r.codes ?? [], data: r.data ?? null, verification: r.verification ?? null };
}

/* ------------------------------------------------------------------ commit */
async function commitStage(ex) {
  const approvals = await db.select().from(approvalRequests).where(eq(approvalRequests.executionId, ex.id)).orderBy(asc(approvalRequests.actionIndex));
  const committed = { ...(ex.checkpoint?.committed ?? {}) };
  const done = [];
  for (const ap of approvals) {
    const idx = String(ap.actionIndex);
    if (committed[idx]) { done.push(committed[idx]); continue; }
    const p = ap.proposedAction.params;
    const key = `${ex.id}:${ap.actionIndex}`;
    const cctx = { hospitalId: ex.hospitalId, userId: ap.decidedBy, actorLabel: `workflow ${ex.id.slice(0, 8)} approved by ${ap.decidedBy?.slice(0, 8)}`, executionId: ex.id, source: "AGENT", phase: "COMMIT" };
    const approval = { approvalRequestId: ap.id };
    const review = ap.needsEnhancedReview;
    let r;
    switch (ap.actionType) {
      case "RESERVE_BED": r = await reserveBed(cctx, { bedId: p.bedId, requestRef: p.requestRef, requirement: p.requirement, approval, approvalRequired: true, allowNeedsReview: review, requireConstraints: true, idempotencyKey: key }); break;
      case "RESERVE_EQUIPMENT": r = await reserveEquipment(cctx, { equipmentId: p.equipmentId, startsAt: p.startsAt, endsAt: p.endsAt, wardId: p.wardId, dischargeId: p.dischargeId, requestRef: p.requestRef, approval, approvalRequired: true, allowNeedsReview: review, idempotencyKey: key }); break;
      case "ASSIGN_STAFF": r = await assignStaff(cctx, { shiftId: p.shiftId, staffId: p.staffId, approval, allowNeedsReview: review, idempotent: true }); break;
      case "CREATE_TRANSFER": r = await createTransfer(cctx, { externalRef: p.externalRef, fromWardId: p.fromWardId, toWardId: p.toWardId, priority: p.priority, idempotencyKey: key }); break;
      case "ADVANCE_TRANSFER": r = await advanceTransfer(cctx, { transferId: p.transferId, targetStatus: p.targetStatus, approval, idempotencyKey: key }); break;
      case "COMPLETE_DISCHARGE_LOGISTICS": r = await completeDischargeLogistics(cctx, { dischargeId: p.dischargeId, approval }); break;
      default: r = { ok: false, status: "REJECTED", codes: ["UNKNOWN_ACTION"] };
    }
    if (!r.ok) {
      await compensate(ex, committed, cctx);
      const fresh = await load(ex.id);
      await cas(fresh, "REJECTED", { result: { outcome: "REJECTED_AT_COMMIT", reason: "Commit-time re-verification failed (state changed since proposal)", codes: r.codes, verificationId: r.verification?.id ?? null, compensated: Object.keys(committed) } });
      await raiseNotification(db, ex.hospitalId, { kind: "ALERT", severity: "WARNING", category: ex.kind, title: `Approved action not committed: ${(r.codes ?? []).slice(0, 2).join(", ")}`, body: `Workflow ${ex.id}: commit-time verification failed.`, entityType: "agent_execution", entityId: ex.id, dedupeKey: `wf-commit-reject:${ex.id}` });
      return;
    }
    // Crash point: write is committed but checkpoint not yet saved. Resume is safe because commands are idempotent.
    await maybeInterrupt(await load(ex.id), "AFTER_COMMIT_WRITE");
    committed[idx] = { actionType: ap.actionType, entityId: r.data?.id ?? null, replayed: !!r.replayed, verificationId: r.verification?.id ?? null };
    await patchCheckpoint(ex.id, { committed });
    done.push(committed[idx]);
  }
  const fresh = await load(ex.id);
  await cas(fresh, "COMPLETED", { result: { outcome: "COMMITTED", committed: done } });
  await audit(db, { hospitalId: ex.hospitalId }, { action: "workflow.completed", entityType: "agent_execution", entityId: ex.id, details: { committed: done } });
}

async function compensate(ex, committed, cctx) {
  for (const c of Object.values(committed).reverse()) {
    try {
      if (c.actionType === "RESERVE_BED" && c.entityId) await releaseReservation(cctx, c.entityId);
      if (c.actionType === "RESERVE_EQUIPMENT" && c.entityId) await cancelEquipmentReservation(cctx, c.entityId);
    } catch {
      /* best effort; the failure is visible via the audit trail */
    }
  }
}

/* ------------------------------------------------------------ control plane */
export async function cancelExecution(ctx, id) {
  const ex = await load(id);
  if (!ex || ex.hospitalId !== ctx.hospitalId) throw notFound("Execution");
  if (["REQUESTED", "AWAITING_APPROVAL", "NEEDS_REVIEW", "RECOVERY_PENDING", "FAILED", "TIMED_OUT"].includes(ex.status) && WORKFLOW_TRANSITIONS[ex.status].includes("CANCELLED")) {
    await cas(ex, "CANCELLED", { error: "Cancelled by user" });
    await db.update(approvalRequests).set({ status: "EXPIRED", updatedAt: new Date() }).where(and(eq(approvalRequests.executionId, id), eq(approvalRequests.status, "PENDING")));
  } else if (ACTIVE_STATES.includes(ex.status)) {
    if (ex.status === "COMMITTING") throw new ApiError(409, "INVALID_STATE", "Commit is in progress and cannot be cancelled");
    await db.update(agentExecutions).set({ cancelRequested: true }).where(eq(agentExecutions.id, id));
  } else throw new ApiError(409, "INVALID_STATE", `Execution is ${ex.status}`);
  await audit(db, ctx, { action: "workflow.cancel", entityType: "agent_execution", entityId: id });
  return load(id);
}

export async function resumeExecution(ctx, id) {
  let ex = await load(id);
  if (!ex || ex.hospitalId !== ctx.hospitalId) throw notFound("Execution");
  if (["FAILED", "TIMED_OUT"].includes(ex.status)) {
    // Manual retry: reset failed tasks, disable injected agent faults, clear dead-letter flag.
    await db.update(agentTasks).set({ status: "PENDING", attempts: 0, error: null }).where(and(eq(agentTasks.executionId, id), eq(agentTasks.status, "FAILED")));
    await db.update(deadLetters).set({ resolvedAt: new Date() }).where(and(eq(deadLetters.executionId, id), isNull(deadLetters.resolvedAt)));
    const resumeStatus = ex.checkpoint?.resumeStatus ?? "AGENT_EXECUTION";
    ex = await cas(ex, "RECOVERY_PENDING", { deadLettered: false, attempt: 0, timeoutAt: new Date(Date.now() + 300_000), checkpoint: sql`${agentExecutions.checkpoint} || ${JSON.stringify({ resumeStatus, faultsFired: [...(ex.checkpoint?.faultsFired ?? []), "failAgent"] })}::jsonb` });
  }
  const res = await runExecution(id, ctx);
  await audit(db, ctx, { action: "workflow.resume", entityType: "agent_execution", entityId: id, details: res });
  return { result: res, execution: await load(id) };
}

// Throttle per hospital: one hospital's sweep must not suppress another's.
const lastSweep = new Map();
export async function recoverStale(ctx, { force = false } = {}) {
  if (!force && Date.now() - (lastSweep.get(ctx.hospitalId) ?? 0) < 30_000) return [];
  lastSweep.set(ctx.hospitalId, Date.now());
  const cutoff = new Date(Date.now() - 15_000);
  const rows = await db
    .select()
    .from(agentExecutions)
    .where(and(eq(agentExecutions.hospitalId, ctx.hospitalId), or(eq(agentExecutions.status, "RECOVERY_PENDING"), and(inArray(agentExecutions.status, ACTIVE_STATES), lt(agentExecutions.updatedAt, cutoff), or(isNull(agentExecutions.leaseUntil), lt(agentExecutions.leaseUntil, new Date()))))))
    .limit(20);
  const out = [];
  for (const r of rows) out.push({ id: r.id, from: r.status, result: await runExecution(r.id, ctx) });
  return out;
}

export async function executionDetail(hospitalId, id) {
  const ex = await load(id);
  if (!ex || ex.hospitalId !== hospitalId) throw notFound("Execution");
  const [tasks, messages, verifications, approvals, dl] = await Promise.all([
    db.select().from(agentTasks).where(eq(agentTasks.executionId, id)).orderBy(asc(agentTasks.createdAt)),
    db.select().from(agentMessages).where(eq(agentMessages.executionId, id)).orderBy(asc(agentMessages.createdAt)),
    db.select().from(verificationResults).where(eq(verificationResults.executionId, id)).orderBy(asc(verificationResults.createdAt)),
    db.select().from(approvalRequests).where(eq(approvalRequests.executionId, id)).orderBy(asc(approvalRequests.actionIndex)),
    db.select().from(deadLetters).where(eq(deadLetters.executionId, id)).orderBy(desc(deadLetters.createdAt)),
  ]);
  return { execution: ex, tasks, messages, verifications, approvals, deadLetters: dl, agents: AGENT_META };
}
