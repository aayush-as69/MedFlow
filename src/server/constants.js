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

// Durable workflow state machine.
export const WORKFLOW_TRANSITIONS = {
  REQUESTED: ["PLANNING", "CANCELLED", "FAILED", "RECOVERY_PENDING", "TIMED_OUT"],
  PLANNING: ["AGENT_EXECUTION", "FAILED", "CANCELLED", "TIMED_OUT", "RECOVERY_PENDING"],
  AGENT_EXECUTION: ["VERIFICATION", "FAILED", "CANCELLED", "TIMED_OUT", "RECOVERY_PENDING"],
  VERIFICATION: ["AWAITING_APPROVAL", "COMPLETED", "REJECTED", "NEEDS_REVIEW", "FAILED", "CANCELLED", "TIMED_OUT", "RECOVERY_PENDING"],
  AWAITING_APPROVAL: ["COMMITTING", "REJECTED", "CANCELLED", "TIMED_OUT"],
  COMMITTING: ["COMPLETED", "REJECTED", "FAILED", "RECOVERY_PENDING", "TIMED_OUT"],
  RECOVERY_PENDING: ["PLANNING", "AGENT_EXECUTION", "VERIFICATION", "COMMITTING", "FAILED", "CANCELLED", "TIMED_OUT"],
  NEEDS_REVIEW: ["CANCELLED"],
  COMPLETED: [],
  REJECTED: [],
  FAILED: ["RECOVERY_PENDING"],
  CANCELLED: [],
  TIMED_OUT: ["RECOVERY_PENDING"],
};

export const TERMINAL_STATES = ["COMPLETED", "REJECTED", "CANCELLED", "NEEDS_REVIEW"];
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
