# API

Base path `/api`. JSON in/out. Non-GET requests need header `x-medflow-csrf: 1`. Optional `Idempotency-Key` on reservation, transfer and workflow creation. Errors: `{ "error": { "code", "message", "details", "requestId" } }`. Verification failures return **409** (conflict), **404** (unknown subject) or **422** with `details.verification` and `details.codes`.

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
| POST `/demo/reset`, GET `/demo/scenarios`, POST `/demo/scenarios/:A-E` | demo:manage (demo hospital only) |
| GET `/health` (outside the router) | public |

Start a workflow: `POST /agents/executions {kind?, requestText?, params, faults?}`. Kinds: `BED_ASSIGNMENT, EQUIPMENT_ALLOCATION, STAFF_COVERAGE, TRANSFER_COORDINATION, DISCHARGE_COMPLETION, OPS_REVIEW`. Without `kind`, the supervisor interprets `requestText` by keywords.
