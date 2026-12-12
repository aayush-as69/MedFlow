# Security

**No regulatory compliance (HIPAA, India DPDP Act, etc.) is claimed.** No formal assessment has been performed.

## Implemented
- **Authentication:** scrypt (salted) password hashes; random 256-bit session tokens stored only as SHA-256 hashes; httpOnly, SameSite=Strict cookie (`Secure` over HTTPS); absolute expiry (setting) and 60-minute idle timeout; lock-out for 15 minutes after 5 failed logins; generic error messages; sessions revoked on role/status/password change.
- **Authorization:** every route declares a required permission, enforced server-side from the database role→permission mapping; denied attempts are audited. UI hiding is cosmetic only.
- **Tenant isolation:** hospital id on all operational tables and queries.
- **CSRF:** SameSite=Strict + mandatory `x-medflow-csrf` header on non-GET + Origin/Host check.
- **Rate limiting:** per IP and per login identity (in-memory; single instance).
- **Input validation:** Zod on every body, UUID validation on path ids, 200 KB body limit, constrained reference formats.
- **Audit logging:** success, denied, conflict and rejected outcomes with actor, entity, redacted details. Keys matching password/token/secret/cookie/api-key/hash are redacted.
- **Untrusted agent/LLM output:** agents are read-only; proposals go through verification and human approval; LLM text is sanitised, never parsed as instructions; tool permissions cannot be altered by agent output; fault injection is restricted.
- **Privacy:** synthetic data only; cases use opaque references; no clinical content fields exist in the schema.
- **Headers:** `nosniff`, `X-Frame-Options: DENY`, same-origin referrer policy, permissions policy.
- **Retention:** configurable windows + manual purge job.
- **Secrets:** API keys read from env on the server; never sent to the client.

## Not implemented / caveats
- TLS termination, WAF, secret manager, MFA, SSO, password reset, per-tenant encryption at rest.
- Audit log is append-by-convention (not tamper-evident / hash-chained).
- Demo mode publishes a shared password for synthetic users: set `MEDFLOW_DEMO_MODE=false` and `MEDFLOW_AUTO_SEED=false` for anything non-demo and create real users.
- `npm audit` reports advisories in transitive dependencies; they were not triaged.
