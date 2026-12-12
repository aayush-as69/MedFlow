import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  doublePrecision,
} from "drizzle-orm/pg-core";

const pk = () => uuid("id").primaryKey().defaultRandom();
const tstz = (name) => timestamp(name, { withTimezone: true });
const stamps = () => ({
  createdAt: tstz("created_at").notNull().defaultNow(),
  updatedAt: tstz("updated_at").notNull().defaultNow(),
});

/* ------------------------------------------------------------------ tenancy */
export const hospitals = pgTable("hospitals", {
  id: pk(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  isDemo: boolean("is_demo").notNull().default(false),
  timezone: text("timezone").notNull().default("UTC"),
  deletedAt: tstz("deleted_at"),
  ...stamps(),
});

export const departments = pgTable(
  "departments",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    code: text("code").notNull(),
    name: text("name").notNull(),
    ...stamps(),
  },
  (t) => [unique("departments_hospital_code_uq").on(t.hospitalId, t.code)],
);

export const wards = pgTable(
  "wards",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    departmentId: uuid("department_id").notNull().references(() => departments.id),
    code: text("code").notNull(),
    name: text("name").notNull(),
    wardType: text("ward_type").notNull().default("GENERAL"),
    capacityLimit: integer("capacity_limit").notNull(),
    ...stamps(),
  },
  (t) => [
    unique("wards_hospital_code_uq").on(t.hospitalId, t.code),
    check("wards_capacity_chk", sql`${t.capacityLimit} >= 0`),
    check("wards_type_chk", sql`${t.wardType} in ('GENERAL','ICU','ISOLATION','PEDIATRIC','SURGICAL','MATERNITY')`),
  ],
);

/* ------------------------------------------------------------- access control */
export const roles = pgTable("roles", {
  id: pk(),
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  ...stamps(),
});

export const permissions = pgTable("permissions", {
  id: pk(),
  key: text("key").notNull().unique(),
  description: text("description").notNull().default(""),
});

export const rolePermissions = pgTable(
  "role_permissions",
  {
    roleId: uuid("role_id").notNull().references(() => roles.id, { onDelete: "cascade" }),
    permissionId: uuid("permission_id").notNull().references(() => permissions.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.roleId, t.permissionId] })],
);

export const users = pgTable(
  "users",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    roleId: uuid("role_id").notNull().references(() => roles.id),
    email: text("email").notNull().unique(),
    displayName: text("display_name").notNull(),
    passwordHash: text("password_hash").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    failedLogins: integer("failed_logins").notNull().default(0),
    lockedUntil: tstz("locked_until"),
    lastLoginAt: tstz("last_login_at"),
    deletedAt: tstz("deleted_at"),
    ...stamps(),
  },
  (t) => [index("users_hospital_idx").on(t.hospitalId)],
);

export const sessions = pgTable(
  "sessions",
  {
    id: pk(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: tstz("expires_at").notNull(),
    lastSeenAt: tstz("last_seen_at").notNull().defaultNow(),
    ip: text("ip"),
    createdAt: tstz("created_at").notNull().defaultNow(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

/* --------------------------------------------------------------------- beds */
export const beds = pgTable(
  "beds",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    wardId: uuid("ward_id").notNull().references(() => wards.id),
    label: text("label").notNull(),
    bedType: text("bed_type").notNull().default("STANDARD"),
    hasIsolation: boolean("has_isolation").notNull().default(false),
    hasMonitoring: boolean("has_monitoring").notNull().default(false),
    status: text("status").notNull().default("AVAILABLE"),
    isActive: boolean("is_active").notNull().default(true),
    version: integer("version").notNull().default(1),
    deletedAt: tstz("deleted_at"),
    ...stamps(),
  },
  (t) => [
    unique("beds_ward_label_uq").on(t.wardId, t.label),
    index("beds_hospital_status_idx").on(t.hospitalId, t.status),
    check("beds_status_chk", sql`${t.status} in ('AVAILABLE','OCCUPIED','CLEANING','OUT_OF_SERVICE')`),
    check("beds_type_chk", sql`${t.bedType} in ('STANDARD','ICU','ISOLATION','PEDIATRIC','BARIATRIC')`),
  ],
);

export const bedReservations = pgTable(
  "bed_reservations",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    bedId: uuid("bed_id").notNull().references(() => beds.id),
    requestRef: text("request_ref").notNull(),
    requestedBy: uuid("requested_by").references(() => users.id),
    requiredBedType: text("required_bed_type"),
    status: text("status").notNull().default("ACTIVE"),
    expiresAt: tstz("expires_at"),
    idempotencyKey: text("idempotency_key"),
    ...stamps(),
  },
  (t) => [
    // Concurrency backstop: at most one ACTIVE reservation per bed.
    uniqueIndex("bed_reservations_one_active_uq").on(t.bedId).where(sql`${t.status} = 'ACTIVE'`),
    unique("bed_reservations_idem_uq").on(t.hospitalId, t.idempotencyKey),
    check("bed_reservations_status_chk", sql`${t.status} in ('ACTIVE','RELEASED','CONVERTED','EXPIRED')`),
  ],
);

export const bedAssignments = pgTable(
  "bed_assignments",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    bedId: uuid("bed_id").notNull().references(() => beds.id),
    reservationId: uuid("reservation_id").references(() => bedReservations.id),
    assignmentRef: text("assignment_ref").notNull(),
    status: text("status").notNull().default("ACTIVE"),
    assignedBy: uuid("assigned_by").references(() => users.id),
    approvedBy: uuid("approved_by").references(() => users.id),
    approvalRequestId: uuid("approval_request_id"),
    startedAt: tstz("started_at").notNull().defaultNow(),
    endedAt: tstz("ended_at"),
    ...stamps(),
  },
  (t) => [
    uniqueIndex("bed_assignments_one_active_uq").on(t.bedId).where(sql`${t.status} = 'ACTIVE'`),
    check("bed_assignments_status_chk", sql`${t.status} in ('ACTIVE','ENDED')`),
  ],
);

/* -------------------------------------------------------------------- staff */
export const staff = pgTable(
  "staff",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    userId: uuid("user_id").references(() => users.id),
    departmentId: uuid("department_id").references(() => departments.id),
    employeeCode: text("employee_code").notNull(),
    displayName: text("display_name").notNull(),
    staffRole: text("staff_role").notNull().default("NURSE"),
    isAvailable: boolean("is_available").notNull().default(true),
    maxWeeklyHours: integer("max_weekly_hours").notNull().default(48),
    maxShiftHours: integer("max_shift_hours").notNull().default(12),
    version: integer("version").notNull().default(1),
    deletedAt: tstz("deleted_at"),
    ...stamps(),
  },
  (t) => [
    unique("staff_hospital_code_uq").on(t.hospitalId, t.employeeCode),
    check("staff_hours_chk", sql`${t.maxWeeklyHours} > 0 and ${t.maxShiftHours} > 0`),
  ],
);

export const staffQualifications = pgTable(
  "staff_qualifications",
  {
    id: pk(),
    staffId: uuid("staff_id").notNull().references(() => staff.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    expiresAt: tstz("expires_at"),
    createdAt: tstz("created_at").notNull().defaultNow(),
  },
  (t) => [unique("staff_qual_uq").on(t.staffId, t.code)],
);

export const staffShifts = pgTable(
  "staff_shifts",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    staffId: uuid("staff_id").references(() => staff.id),
    wardId: uuid("ward_id").notNull().references(() => wards.id),
    startsAt: tstz("starts_at").notNull(),
    endsAt: tstz("ends_at").notNull(),
    requiredQualification: text("required_qualification"),
    status: text("status").notNull().default("OPEN"),
    requiresSupervisorApproval: boolean("requires_supervisor_approval").notNull().default(false),
    approvedBy: uuid("approved_by").references(() => users.id),
    version: integer("version").notNull().default(1),
    ...stamps(),
  },
  (t) => [
    index("staff_shifts_staff_time_idx").on(t.staffId, t.startsAt),
    index("staff_shifts_hospital_time_idx").on(t.hospitalId, t.startsAt),
    check("staff_shifts_time_chk", sql`${t.endsAt} > ${t.startsAt}`),
    check("staff_shifts_status_chk", sql`${t.status} in ('OPEN','ASSIGNED','CANCELLED')`),
    check("staff_shifts_assigned_chk", sql`(${t.status} = 'ASSIGNED') = (${t.staffId} is not null) or ${t.status} = 'CANCELLED'`),
  ],
);

/* ---------------------------------------------------------------- equipment */
export const equipment = pgTable(
  "equipment",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    assetTag: text("asset_tag").notNull(),
    equipmentType: text("equipment_type").notNull(),
    category: text("category").notNull().default("MEDICAL"),
    status: text("status").notNull().default("AVAILABLE"),
    currentWardId: uuid("current_ward_id").references(() => wards.id),
    version: integer("version").notNull().default(1),
    deletedAt: tstz("deleted_at"),
    ...stamps(),
  },
  (t) => [
    unique("equipment_hospital_tag_uq").on(t.hospitalId, t.assetTag),
    index("equipment_type_idx").on(t.hospitalId, t.equipmentType),
    check("equipment_status_chk", sql`${t.status} in ('AVAILABLE','IN_USE','MAINTENANCE','RETIRED')`),
    check("equipment_category_chk", sql`${t.category} in ('MEDICAL','NONMEDICAL')`),
  ],
);

export const equipmentReservations = pgTable(
  "equipment_reservations",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    equipmentId: uuid("equipment_id").notNull().references(() => equipment.id),
    wardId: uuid("ward_id").references(() => wards.id),
    dischargeId: uuid("discharge_id"),
    requestRef: text("request_ref").notNull(),
    startsAt: tstz("starts_at").notNull(),
    endsAt: tstz("ends_at").notNull(),
    status: text("status").notNull().default("ACTIVE"),
    requestedBy: uuid("requested_by").references(() => users.id),
    idempotencyKey: text("idempotency_key"),
    ...stamps(),
  },
  (t) => [
    index("equipment_res_eq_time_idx").on(t.equipmentId, t.startsAt),
    unique("equipment_res_idem_uq").on(t.hospitalId, t.idempotencyKey),
    check("equipment_res_time_chk", sql`${t.endsAt} > ${t.startsAt}`),
    check("equipment_res_status_chk", sql`${t.status} in ('ACTIVE','CHECKED_OUT','RETURNED','CANCELLED')`),
  ],
);

export const equipmentMaintenance = pgTable(
  "equipment_maintenance",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    equipmentId: uuid("equipment_id").notNull().references(() => equipment.id),
    status: text("status").notNull().default("IN_PROGRESS"),
    reason: text("reason").notNull(),
    startsAt: tstz("starts_at").notNull().defaultNow(),
    expectedEndAt: tstz("expected_end_at"),
    completedAt: tstz("completed_at"),
    ...stamps(),
  },
  (t) => [
    index("equipment_maint_eq_idx").on(t.equipmentId, t.status),
    check("equipment_maint_status_chk", sql`${t.status} in ('SCHEDULED','IN_PROGRESS','COMPLETED')`),
  ],
);

export const equipmentCustodyEvents = pgTable(
  "equipment_custody_events",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    equipmentId: uuid("equipment_id").notNull().references(() => equipment.id),
    reservationId: uuid("reservation_id").references(() => equipmentReservations.id),
    eventType: text("event_type").notNull(),
    fromWardId: uuid("from_ward_id").references(() => wards.id),
    toWardId: uuid("to_ward_id").references(() => wards.id),
    actorUserId: uuid("actor_user_id").references(() => users.id),
    occurredAt: tstz("occurred_at").notNull().defaultNow(),
  },
  (t) => [
    index("equipment_custody_eq_idx").on(t.equipmentId, t.occurredAt),
    check("equipment_custody_type_chk", sql`${t.eventType} in ('CHECK_OUT','RETURN','MOVE')`),
  ],
);

/* ---------------------------------------------------------------- transfers */
export const transferRequests = pgTable(
  "transfer_requests",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    externalRef: text("external_ref").notNull(),
    fromWardId: uuid("from_ward_id").notNull().references(() => wards.id),
    toWardId: uuid("to_ward_id").notNull().references(() => wards.id),
    status: text("status").notNull().default("REQUESTED"),
    priority: text("priority").notNull().default("ROUTINE"),
    slaMinutes: integer("sla_minutes").notNull().default(120),
    requestedAt: tstz("requested_at").notNull().defaultNow(),
    receivingAckAt: tstz("receiving_ack_at"),
    receivingAckBy: uuid("receiving_ack_by").references(() => users.id),
    handoffRecordedAt: tstz("handoff_recorded_at"),
    handoffAckBy: uuid("handoff_ack_by").references(() => users.id),
    completedAt: tstz("completed_at"),
    createdBy: uuid("created_by").references(() => users.id),
    idempotencyKey: text("idempotency_key"),
    version: integer("version").notNull().default(1),
    ...stamps(),
  },
  (t) => [
    unique("transfer_ref_uq").on(t.hospitalId, t.externalRef),
    unique("transfer_idem_uq").on(t.hospitalId, t.idempotencyKey),
    index("transfer_status_idx").on(t.hospitalId, t.status),
    check("transfer_wards_chk", sql`${t.fromWardId} <> ${t.toWardId}`),
    check("transfer_status_chk", sql`${t.status} in ('REQUESTED','APPROVED','ACCEPTED','IN_TRANSIT','COMPLETED','CANCELLED')`),
    check("transfer_priority_chk", sql`${t.priority} in ('ROUTINE','URGENT')`),
  ],
);

export const transferApprovals = pgTable(
  "transfer_approvals",
  {
    id: pk(),
    transferId: uuid("transfer_id").notNull().references(() => transferRequests.id, { onDelete: "cascade" }),
    approvalType: text("approval_type").notNull(),
    approvedBy: uuid("approved_by").notNull().references(() => users.id),
    approvedAt: tstz("approved_at").notNull().defaultNow(),
  },
  (t) => [unique("transfer_approval_uq").on(t.transferId, t.approvalType)],
);

/* --------------------------------------------------------------- discharges */
export const dischargeAuthorizations = pgTable(
  "discharge_authorizations",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    caseRef: text("case_ref").notNull(),
    wardId: uuid("ward_id").notNull().references(() => wards.id),
    bedId: uuid("bed_id").references(() => beds.id),
    status: text("status").notNull().default("PENDING_CLINICIAN"),
    // Opaque reference to the clinician order in the clinical system of record. No clinical content stored.
    authorizedByRef: text("authorized_by_ref"),
    authorizedAt: tstz("authorized_at"),
    transportRequired: boolean("transport_required").notNull().default(false),
    expectedDischargeAt: tstz("expected_discharge_at"),
    logisticsCompletedAt: tstz("logistics_completed_at"),
    completedBy: uuid("completed_by").references(() => users.id),
    version: integer("version").notNull().default(1),
    ...stamps(),
  },
  (t) => [
    unique("discharge_case_uq").on(t.hospitalId, t.caseRef),
    index("discharge_status_idx").on(t.hospitalId, t.status),
    check("discharge_status_chk", sql`${t.status} in ('PENDING_CLINICIAN','AUTHORIZED','LOGISTICS_COMPLETE','REVOKED')`),
    check(
      "discharge_auth_required_chk",
      sql`${t.status} not in ('AUTHORIZED','LOGISTICS_COMPLETE') or (${t.authorizedAt} is not null and ${t.authorizedByRef} is not null)`,
    ),
  ],
);

export const dischargeTasks = pgTable(
  "discharge_tasks",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    dischargeId: uuid("discharge_id").notNull().references(() => dischargeAuthorizations.id, { onDelete: "cascade" }),
    taskType: text("task_type").notNull(),
    status: text("status").notNull().default("PENDING"),
    dueAt: tstz("due_at"),
    blockedReason: text("blocked_reason"),
    completedBy: uuid("completed_by").references(() => users.id),
    completedAt: tstz("completed_at"),
    ...stamps(),
  },
  (t) => [
    unique("discharge_task_uq").on(t.dischargeId, t.taskType),
    check("discharge_task_status_chk", sql`${t.status} in ('PENDING','DONE','BLOCKED')`),
    check("discharge_task_type_chk", sql`${t.taskType} in ('DOCUMENTATION','BILLING_CLEARANCE','TRANSPORT_BOOKING','EQUIPMENT_RETURN','BED_TURNOVER')`),
  ],
);

export const transportRequests = pgTable(
  "transport_requests",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    dischargeId: uuid("discharge_id").references(() => dischargeAuthorizations.id),
    transferId: uuid("transfer_id").references(() => transferRequests.id),
    mode: text("mode").notNull(),
    status: text("status").notNull().default("REQUESTED"),
    scheduledAt: tstz("scheduled_at"),
    confirmedBy: uuid("confirmed_by").references(() => users.id),
    ...stamps(),
  },
  (t) => [check("transport_status_chk", sql`${t.status} in ('REQUESTED','CONFIRMED','COMPLETED','CANCELLED')`)],
);

/* ----------------------------------------------------------- agents / workflow */
export const agentExecutions = pgTable(
  "agent_executions",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    kind: text("kind").notNull(),
    requestText: text("request_text").notNull().default(""),
    params: jsonb("params").notNull().default({}),
    status: text("status").notNull().default("REQUESTED"),
    checkpoint: jsonb("checkpoint").notNull().default({}),
    result: jsonb("result"),
    error: text("error"),
    idempotencyKey: text("idempotency_key").notNull(),
    requestedBy: uuid("requested_by").references(() => users.id),
    attempt: integer("attempt").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    leaseUntil: tstz("lease_until"),
    timeoutAt: tstz("timeout_at"),
    cancelRequested: boolean("cancel_requested").notNull().default(false),
    deadLettered: boolean("dead_lettered").notNull().default(false),
    llmProvider: text("llm_provider").notNull().default("none"),
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    startedAt: tstz("started_at"),
    finishedAt: tstz("finished_at"),
    ...stamps(),
  },
  (t) => [
    unique("agent_exec_idem_uq").on(t.hospitalId, t.idempotencyKey),
    index("agent_exec_status_idx").on(t.hospitalId, t.status),
    check(
      "agent_exec_status_chk",
      sql`${t.status} in ('REQUESTED','PLANNING','AGENT_EXECUTION','VERIFICATION','AWAITING_APPROVAL','COMMITTING','COMPLETED','REJECTED','FAILED','CANCELLED','TIMED_OUT','NEEDS_REVIEW','RECOVERY_PENDING')`,
    ),
  ],
);

export const agentTasks = pgTable(
  "agent_tasks",
  {
    id: pk(),
    executionId: uuid("execution_id").notNull().references(() => agentExecutions.id, { onDelete: "cascade" }),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    agentKey: text("agent_key").notNull(),
    taskKey: text("task_key").notNull(),
    dependsOn: jsonb("depends_on").notNull().default([]),
    status: text("status").notNull().default("PENDING"),
    input: jsonb("input").notNull().default({}),
    output: jsonb("output"),
    toolCalls: jsonb("tool_calls").notNull().default([]),
    retryHistory: jsonb("retry_history").notNull().default([]),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    durationMs: integer("duration_ms"),
    startedAt: tstz("started_at"),
    finishedAt: tstz("finished_at"),
    createdAt: tstz("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique("agent_task_uq").on(t.executionId, t.taskKey),
    check("agent_task_status_chk", sql`${t.status} in ('PENDING','RUNNING','SUCCEEDED','FAILED','SKIPPED')`),
  ],
);

export const agentMessages = pgTable(
  "agent_messages",
  {
    id: pk(),
    executionId: uuid("execution_id").notNull().references(() => agentExecutions.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").references(() => agentTasks.id, { onDelete: "set null" }),
    fromAgent: text("from_agent").notNull(),
    toAgent: text("to_agent").notNull(),
    messageType: text("message_type").notNull(),
    payload: jsonb("payload").notNull().default({}),
    createdAt: tstz("created_at").notNull().defaultNow(),
  },
  (t) => [index("agent_msg_exec_idx").on(t.executionId, t.createdAt)],
);

export const verificationResults = pgTable(
  "verification_results",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    executionId: uuid("execution_id").references(() => agentExecutions.id, { onDelete: "set null" }),
    category: text("category").notNull(),
    actionType: text("action_type").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id"),
    source: text("source").notNull().default("MANUAL"),
    phase: text("phase").notNull().default("PRE_APPROVAL"),
    proposal: jsonb("proposal").notNull().default({}),
    status: text("status").notNull(),
    reasons: jsonb("reasons").notNull().default([]),
    evidence: jsonb("evidence").notNull().default([]),
    verifier: text("verifier").notNull().default("medflow-verification-engine/1.0"),
    createdAt: tstz("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("verification_hospital_time_idx").on(t.hospitalId, t.createdAt),
    index("verification_exec_idx").on(t.executionId),
    check("verification_status_chk", sql`${t.status} in ('VERIFIED','REJECTED','NEEDS_REVIEW','INSUFFICIENT_EVIDENCE')`),
  ],
);

export const approvalRequests = pgTable(
  "approval_requests",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    executionId: uuid("execution_id").references(() => agentExecutions.id, { onDelete: "cascade" }),
    verificationId: uuid("verification_id").references(() => verificationResults.id),
    actionIndex: integer("action_index").notNull().default(0),
    actionType: text("action_type").notNull(),
    proposedAction: jsonb("proposed_action").notNull().default({}),
    requiredPermission: text("required_permission").notNull(),
    needsEnhancedReview: boolean("needs_enhanced_review").notNull().default(false),
    status: text("status").notNull().default("PENDING"),
    requestedBy: uuid("requested_by").references(() => users.id),
    decidedBy: uuid("decided_by").references(() => users.id),
    decidedAt: tstz("decided_at"),
    decisionNote: text("decision_note"),
    ...stamps(),
  },
  (t) => [
    unique("approval_exec_action_uq").on(t.executionId, t.actionIndex),
    index("approval_status_idx").on(t.hospitalId, t.status),
    check("approval_status_chk", sql`${t.status} in ('PENDING','APPROVED','REJECTED','EXPIRED')`),
  ],
);

export const deadLetters = pgTable("dead_letters", {
  id: pk(),
  hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
  executionId: uuid("execution_id").references(() => agentExecutions.id, { onDelete: "cascade" }),
  reason: text("reason").notNull(),
  payload: jsonb("payload").notNull().default({}),
  resolvedAt: tstz("resolved_at"),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

/* --------------------------------------------------- audit / alerts / settings */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").references(() => hospitals.id),
    actorUserId: uuid("actor_user_id"),
    actorLabel: text("actor_label").notNull().default("system"),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id"),
    outcome: text("outcome").notNull().default("SUCCESS"),
    details: jsonb("details").notNull().default({}),
    ip: text("ip"),
    createdAt: tstz("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("audit_hospital_time_idx").on(t.hospitalId, t.createdAt),
    index("audit_entity_idx").on(t.entityType, t.entityId),
    check("audit_outcome_chk", sql`${t.outcome} in ('SUCCESS','DENIED','CONFLICT','REJECTED','ERROR')`),
  ],
);

export const notifications = pgTable(
  "notifications",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    kind: text("kind").notNull().default("ALERT"),
    severity: text("severity").notNull().default("WARNING"),
    category: text("category").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    entityType: text("entity_type"),
    entityId: text("entity_id"),
    status: text("status").notNull().default("OPEN"),
    dedupeKey: text("dedupe_key"),
    acknowledgedBy: uuid("acknowledged_by").references(() => users.id),
    acknowledgedAt: tstz("acknowledged_at"),
    resolvedAt: tstz("resolved_at"),
    ...stamps(),
  },
  (t) => [
    uniqueIndex("notifications_open_dedupe_uq").on(t.hospitalId, t.dedupeKey).where(sql`${t.status} <> 'RESOLVED' and ${t.dedupeKey} is not null`),
    index("notifications_status_idx").on(t.hospitalId, t.status),
    check("notifications_status_chk", sql`${t.status} in ('OPEN','ACKNOWLEDGED','RESOLVED')`),
    check("notifications_severity_chk", sql`${t.severity} in ('INFO','WARNING','CRITICAL')`),
    check("notifications_kind_chk", sql`${t.kind} in ('ALERT','ESCALATION')`),
  ],
);

export const systemSettings = pgTable(
  "system_settings",
  {
    id: pk(),
    hospitalId: uuid("hospital_id").notNull().references(() => hospitals.id),
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
    updatedBy: uuid("updated_by").references(() => users.id),
    ...stamps(),
  },
  (t) => [unique("settings_hospital_key_uq").on(t.hospitalId, t.key)],
);
