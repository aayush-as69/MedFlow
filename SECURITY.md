# Security

**No regulatory compliance (HIPAA, India DPDP Act, etc.) is claimed.** No formal assessment has been performed.

## Implemented
- **Authentication:** scrypt (salted) password hashes; random 256-bit session tokens stored only as SHA-256 hashes; httpOnly, SameSite=Strict cookie (`Secure` over HTTPS); `Secure` in production builds; absolute expiry (setting, 1–24 h) and 60-minute idle timeout; lock-out for 15 minutes after 5 failed logins, counted atomically so parallel guesses cannot skip it; unknown emails take the same hashing time as real ones; generic error messages; sessions revoked on role/status/password change.
- **Authorization:** every route declares a required permission, enforced server-side from the database role→permission mapping; denied attempts are audited. UI hiding is cosmetic only.
- **Tenant isolation:** hospital id on all operational tables and queries.
- **CSRF:** SameSite=Strict + mandatory `x-medflow-csrf` header on non-GET + Origin/Host check.
- **Rate limiting:** per client address and per login identity (in-memory; single instance). The address comes from `X-Forwarded-For` counted from the right by `TRUST_PROXY`, never the client-typed left-most entry, and the per-account login limit does not depend on the address at all.
- **Approvals:** manual actions never approve themselves. When an action needs approval, the server records a pending approval request (HTTP 202) that a different user with the required permission must decide; the action is then verified again at commit with the approval request as evidence (workflow commits run as the approver; manual commits keep the requester as the actor and name the approver in the audit label). Agent workflows use the same four-eyes rule (`workflow.four_eyes`, which can only be turned off for the demo hospital while demo mode is on).
- **Settings limits:** every setting has an allowed range; four-eyes cannot be turned off outside demo mode, and audit retention cannot go below 365 days, so an admin cannot erase the audit trail through settings.
- **Input validation:** Zod on every body, UUID validation on path ids, 200 KB body limit, constrained reference formats.
- **Audit logging:** success, denied, conflict and rejected outcomes with actor, entity, redacted details. Keys matching password/token/secret/cookie/api-key/hash are redacted.
- **Untrusted agent/LLM output:** agents are read-only; proposals go through verification and human approval; LLM text is sanitised, never parsed as instructions; tool permissions cannot be altered by agent output; fault injection is restricted.
- **Privacy:** synthetic data only; cases use opaque references; no clinical content fields exist in the schema.
- **Headers:** Content-Security-Policy (same-origin only, no framing; scripts and styles still allow `'unsafe-inline'` for Next.js hydration), HSTS in production, `nosniff`, `X-Frame-Options: DENY`, same-origin referrer policy, permissions policy.
- **Retention:** configurable windows (with minimums) + manual purge job.
- **Demo mode:** off unless `MEDFLOW_DEMO_MODE=true`; while off, the demo accounts are hidden and cannot sign in.
- **Secrets:** API keys read from env on the server; never sent to the client.

## Not implemented / caveats
- TLS termination, WAF, secret manager, MFA, SSO, password reset, per-tenant encryption at rest.
- Audit log is append-by-convention (not tamper-evident / hash-chained).
- Demo mode publishes a shared password for synthetic users. It is off by default; never turn it on for a deployment with real data.
- The CSP still allows inline scripts and styles; nonce-based CSP is not wired up.
- `npm audit` reports advisories in transitive dependencies; they were not triaged.
