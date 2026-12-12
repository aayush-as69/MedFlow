// Shared constants: RBAC matrix, settings defaults, workflow state machine.

export const PERMISSIONS = {
  "dashboard:read": "View the operations command center",
  "beds:read": "View beds and reservations",
  "beds:reserve": "Reserve beds",
  "beds:assign": "Approve and commit bed assignments",
  "beds:manage": "Change bed operational status",
  "staff:read": "View staff rosters",
  "staff:assign": "Assign staff to shifts",
  "staff:approve": "Supervisor approval for shift assignments",
  "equipment:read": "View equipment inventory",
  "equipment:reserve": "Reserve / check out / return equipment",
  "equipment:maintain": "Manage equipment maintenance",
  "transfers:read": "View transfers",
  "transfers:manage": "Create and advance transfers",
  "transfers:approve": "Record transfer administrative approvals",
  "discharge:read": "View discharge logistics",
  "discharge:manage": "Update discharge administrative tasks",
  "discharge:complete": "Acknowledge operational completion of discharge logistics",
  "agents:read": "View agent executions",
  "agents:run": "Start and control agent workflows",
  "approvals:read": "View approval requests",
  "approvals:decide": "Decide human approval requests",
  "verification:read": "View verification results",
  "audit:read": "View audit events",
  "alerts:read": "View alerts and escalations",
  "alerts:manage": "Acknowledge and resolve alerts",
  "analytics:read": "View operational analytics",
  "users:manage": "Administer users and roles",
  "settings:manage": "Change system configuration",
  "demo:manage": "Run demo scenarios and reset demo data",
};

const READ_ALL = [
  "dashboard:read", "beds:read", "staff:read", "equipment:read", "transfers:read", "discharge:read",
  "agents:read", "approvals:read", "verification:read", "alerts:read", "analytics:read",
];

export const ROLES = {
  admin: {
    name: "Hospital Administrator",
    description: "Full operational and administrative access within the hospital.",
    permissions: Object.keys(PERMISSIONS),
  },
  bed_coordinator: {
    name: "Bed Management Coordinator",
    description: "Reserves and assigns beds, runs bed workflows.",
    permissions: [...READ_ALL, "beds:reserve", "beds:assign", "beds:manage", "agents:run", "approvals:decide", "alerts:manage", "transfers:approve"],
  },
  nursing_supervisor: {
    name: "Nursing Supervisor",
    description: "Staff coverage and supervisor approvals.",
    permissions: [...READ_ALL, "staff:assign", "staff:approve", "approvals:decide", "agents:run", "alerts:manage", "transfers:approve"],
  },
  equipment_manager: {
    name: "Equipment Manager",
    description: "Equipment reservations, custody and maintenance.",
    permissions: [...READ_ALL, "equipment:reserve", "equipment:maintain", "agents:run", "approvals:decide", "alerts:manage"],
  },
  transfer_coordinator: {
    name: "Transfer Coordinator",
    description: "Creates and advances operational transfers.",
    permissions: [...READ_ALL, "transfers:manage", "transfers:approve", "beds:reserve", "agents:run", "approvals:decide", "alerts:manage"],
  },
  discharge_coordinator: {
    name: "Discharge Logistics Coordinator",
    description: "Administrative discharge logistics (never clinical decisions).",
    permissions: [...READ_ALL, "discharge:manage", "discharge:complete", "equipment:reserve", "agents:run", "approvals:decide", "alerts:manage"],
  },
  auditor: {
    name: "Operational Auditor",
    description: "Read-only access including audit trail.",
    permissions: [...READ_ALL, "audit:read"],
  },
};

export const DEFAULT_SETTINGS = {
  "bed.require_assignment_approval": true,
  "staff.min_rest_hours": 8,
  "staff.hours_warning_ratio": 0.9,
  "transfer.required_approvals": ["SENDING_UNIT", "BED_MANAGEMENT"],
  "transfer.default_sla_minutes": 120,
  "workflow.max_attempts": 2,
  "workflow.timeout_seconds": 300,
  "workflow.four_eyes": true,
  "workflow.min_confidence": 0.5,
  "agent.llm_provider": "none",
  "retention.notification_days": 90,
  "retention.execution_days": 180,
  "retention.audit_days": 2555,
  "security.session_hours": 8,
};

export const TRANSFER_APPROVAL_TYPES = ["SENDING_UNIT", "BED_MANAGEMENT", "RECEIVING_UNIT"];

// Allowed values for each setting. The settings endpoint rejects anything outside these limits, so an admin
// cannot switch a safety rule off by setting it to 0, a negative number or an empty list.
export const SETTING_LIMITS = {
  "bed.require_assignment_approval": { type: "boolean" },
  "staff.min_rest_hours": { type: "number", min: 0, max: 24 },
  "staff.hours_warning_ratio": { type: "number", min: 0.1, max: 1 },
  "transfer.required_approvals": { type: "list", values: TRANSFER_APPROVAL_TYPES, minItems: 1 },
  "transfer.default_sla_minutes": { type: "number", min: 5, max: 1440, integer: true },
  "workflow.max_attempts": { type: "number", min: 1, max: 10, integer: true },
  "workflow.timeout_seconds": { type: "number", min: 30, max: 3600, integer: true },
  "workflow.four_eyes": { type: "boolean", lockedOnOutsideDemo: true },
  "workflow.min_confidence": { type: "number", min: 0, max: 1 },
  "agent.llm_provider": { type: "enum", values: ["none", "gemini", "openai"] },
  "retention.notification_days": { type: "number", min: 1, max: 3650, integer: true },
  "retention.execution_days": { type: "number", min: 7, max: 3650, integer: true },
  // Audit history is kept for at least a year; it can never be emptied from the settings screen.
  "retention.audit_days": { type: "number", min: 365, max: 3650, integer: true },
  "security.session_hours": { type: "number", min: 1, max: 24 },
};

// Returns an error message, or null when the value is allowed.
export function checkSettingValue(key, value, { isDemo = false } = {}) {
  const rule = SETTING_LIMITS[key];
  if (!rule) return "Unknown setting key";
  switch (rule.type) {
    case "boolean":
      if (typeof value !== "boolean") return "Value must be true or false";
      if (rule.lockedOnOutsideDemo && !isDemo && value === false) return "This safeguard can only be turned off in the demo hospital";
      return null;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return "Value must be a number";
      if (rule.integer && !Number.isInteger(value)) return "Value must be a whole number";
      if (value < rule.min || value > rule.max) return `Value must be between ${rule.min} and ${rule.max}`;
      return null;
    case "enum":
      return rule.values.includes(value) ? null : `Value must be one of ${rule.values.join(", ")}`;
    case "list":
      if (!Array.isArray(value) || !value.every((x) => rule.values.includes(x))) return `Each value must be one of ${rule.values.join(", ")}`;
      if (value.length < rule.minItems) return `At least ${rule.minItems} value is required`;
      if (new Set(value).size !== value.length) return "Values must not repeat";
      return null;
    default:
      return "Unsupported setting";
  }
}

// Durable workflow state machine.
export const WORKFLOW_TRANSITIONS = {
  REQUESTED: ["PLANNING", "CANCELLED", "FAILED", "RECOVERY_PENDING", "TIMED_OUT"],
  PLANNING: ["AGENT_EXECUTION", "FAILED", "CANCELLED", "TIMED_OUT", "RECOVERY_PENDING"],
  AGENT_EXECUTION: ["VERIFICATION", "FAILED", "CANCELLED", "TIMED_OUT", "RECOVERY_PENDING"],
  VERIFICATION: ["AWAITING_APPROVAL", "COMPLETED", "REJECTED", "NEEDS_REVIEW", "FAILED", "CANCELLED", "TIMED_OUT", "RECOVERY_PENDING"],
  AWAITING_APPROVAL: ["COMMITTING", "REJECTED", "CANCELLED", "TIMED_OUT"],
  // No TIMED_OUT here: the commit may already be written, so a slow commit is recovered (idempotently), never abandoned.
  COMMITTING: ["COMPLETED", "REJECTED", "FAILED", "RECOVERY_PENDING"],
  RECOVERY_PENDING: ["PLANNING", "AGENT_EXECUTION", "VERIFICATION", "COMMITTING", "FAILED", "CANCELLED", "TIMED_OUT"],
  NEEDS_REVIEW: ["CANCELLED"],
  COMPLETED: [],
  REJECTED: [],
  FAILED: ["RECOVERY_PENDING"],
  CANCELLED: [],
  TIMED_OUT: ["RECOVERY_PENDING"],
};

// States in which a workflow stops running (FAILED and TIMED_OUT can still be resumed by a person).
export const TERMINAL_STATES = ["COMPLETED", "REJECTED", "FAILED", "CANCELLED", "TIMED_OUT", "NEEDS_REVIEW"];
export const ACTIVE_STATES = ["REQUESTED", "PLANNING", "AGENT_EXECUTION", "VERIFICATION", "COMMITTING"];

export const WORKFLOW_KINDS = [
  "BED_ASSIGNMENT",
  "EQUIPMENT_ALLOCATION",
  "STAFF_COVERAGE",
  "TRANSFER_COORDINATION",
  "DISCHARGE_COMPLETION",
  "OPS_REVIEW",
];

// Static, publicly known synthetic demo password (demo hospital only).
export const DEMO_PASSWORD = "medflow-demo";
