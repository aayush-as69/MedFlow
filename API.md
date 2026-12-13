# API

Base path `/api`. JSON in/out. Authentication is the httpOnly `medflow_session` cookie set by `POST /auth/login`. Path ids must be UUIDs, bodies are limited to 200 KB, and each client address is limited to 600 requests per minute (login: 8 attempts per minute per email and 30 per address). Non-GET requests need header `x-medflow-csrf: 1`. Optional `Idempotency-Key` on reservation, transfer and workflow creation. Errors: `{ "error": { "code", "message", "details", "requestId" } }`. Verification failures return **409** (conflict), **404** (unknown subject) or **422** with `details.verification` and `details.codes`.

Manual actions that need a second person's approval (bed assignment while `bed.require_assignment_approval` is on, shifts that need supervisor approval) return **202** `{ status: "AWAITING_APPROVAL", approvalRequest: { id, requiredPermission } }`. Repeating the request reuses the pending approval. A different user holding the required permission decides it with `POST /approvals/:id/decide`; on approval the action is committed and verified again, and the decision response includes `commit`.

| Method & path | Permission |
|---|---|
| POST `/auth/login`, POST `/auth/logout`, GET `/auth/me`, GET `/demo/status` | public / session |
| GET `/dashboard` | dashboard:read |
| GET `/beds` · POST `/beds/:id/reserve` · POST `/reservations/:id/assign` · POST `/reservations/:id/release` · PATCH `/beds/:id/status` | beds:read / reserve / assign / reserve / manage |
| GET `/staff` · POST `/shifts` · POST `/shifts/:id/assign` · POST `/shifts/:id/unassign` | staff:read / assign |
| GET `/equipment` · POST `/equipment/:id/reserve` · POST `/equipment-reservations/:id/{checkout,return,cancel}` · POST `/equipment/:id/maintenance` | equipment:read / reserve / maintain |
| GET `/transfers` · POST `/transfers` · POST `/transfers/:id/{approve,advance,handoff,cancel}` | transfers:read / manage / approve |
| GET `/discharge` · PATCH `/discharge/:id/tasks/:taskId` · POST `/discharge/:id/transport` · POST `/discharge/:id/complete` | discharge:read / manage / complete |
| GET `/agents/registry`, GET `/agents/executions`, GET `/agents/executions/:id` | agents:read |
| POST `/agents/executions`, POST `/agents/executions/:id/{cancel,resume}`, POST `/agents/recover` | agents:run |
| GET `/approvals`, POST `/approvals/:id/decide` | approvals:read / approvals:decide (+ the action's required permission, four-eyes) |
| GET `/verification` | verification:read |
| GET `/audit` | audit:read |
| GET `/alerts`, POST `/alerts/scan`, POST `/alerts/:id/{ack,resolve}` | alerts:read / alerts:manage |
| GET `/analytics` | analytics:read |
| GET/POST `/admin/users`, PATCH `/admin/users/:id`, GET `/admin/roles` | users:manage |
| GET/PUT `/admin/settings`, POST `/admin/retention/run` | settings:manage |
| GET `/demo/scenarios` · POST `/demo/reset` · POST `/demo/scenarios/:A-E` | demo:manage (reset and run only for the demo hospital while demo mode is on) |
| GET `/health` (outside the router) | public |

Start a workflow: `POST /agents/executions {kind?, requestText?, params, faults?}`. Kinds: `BED_ASSIGNMENT, EQUIPMENT_ALLOCATION, STAFF_COVERAGE, TRANSFER_COORDINATION, DISCHARGE_COMPLETION, OPS_REVIEW`. Without `kind`, the supervisor interprets `requestText` by keywords (the kind with the most matching words wins; equipment and staffing words outrank the generic "bed/ward").
