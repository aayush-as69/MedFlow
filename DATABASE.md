# Database

Schema: `src/db/schema.js` (Drizzle, PostgreSQL). SQL migrations: `drizzle/0000_medflow_initial.sql` (generated) and `drizzle/0001_overlap_guards.sql` (hand-written exclusion constraints), applied with `npm run db:migrate`. After a schema change run `npm run db:generate` and commit the new migration. UUID primary keys, `created_at/updated_at`, foreign keys, check constraints on every status/enum column.

Tables: hospitals, departments, wards, beds, bed_reservations, bed_assignments, staff, staff_qualifications, staff_shifts, equipment, equipment_reservations, equipment_maintenance, equipment_custody_events, transfer_requests, transfer_approvals, discharge_authorizations, discharge_tasks, transport_requests, users, roles, permissions, role_permissions, sessions, agent_executions, agent_tasks, agent_messages, verification_results, approval_requests, dead_letters, audit_events, notifications, system_settings.

## Integrity & concurrency
- `bed_reservations_one_active_uq`, `bed_assignments_one_active_uq`: partial unique indexes — at most one ACTIVE row per bed (backstop for the application locks; tested by inserting directly).
- Unique idempotency keys: `(hospital_id, idempotency_key)` on reservations, transfers, executions; `(hospital_id, external_ref)` on transfers; `(execution_id, action_index)` on approvals; `(execution_id, task_key)` on tasks.
- Exclusion constraints (btree_gist): no two ASSIGNED shifts for one staff member overlap; no two ACTIVE/CHECKED_OUT reservations for one equipment unit overlap.
- Bed holds carry `expires_at`; reads ignore expired holds and writers mark them `EXPIRED` before reserving.
- Checks: shift end > start; ward capacity ≥ 0; transfer wards differ; discharge `AUTHORIZED/LOGISTICS_COMPLETE` requires authorization reference and timestamp; ASSIGNED shift requires staff.
- Optimistic `version` columns on beds, staff, shifts, equipment, transfers, discharges (incremented on writes); pessimistic `SELECT … FOR UPDATE` in commands.
- Notifications: partial unique `(hospital_id, dedupe_key)` while unresolved.
- Soft delete (`deleted_at`) only on hospitals, users, staff, beds, equipment; audit/verification rows are never soft-deleted.
- Demo data is isolated by hospital (`MFD-DEMO`, `is_demo=true`); reset deletes only that hospital's rows.
