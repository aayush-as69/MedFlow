import crypto from "node:crypto";
import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "../db";
import {
  auditEvents,
  bedReservations,
  beds,
  notifications,
  permissions,
  rolePermissions,
  roles,
  sessions,
  systemSettings,
  users,
} from "../db/schema";
import { DEFAULT_SETTINGS, checkSettingValue } from "./constants";

/* ------------------------------------------------------------------ errors */
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const notFound = (what = "Resource") => new ApiError(404, "NOT_FOUND", `${what} not found`);

/* --------------------------------------------------------------- redaction */
const SENSITIVE = /(pass(word)?|token|secret|authorization|cookie|api[_-]?key|hash)/i;
export function redact(value, depth = 0) {
  if (depth > 6 || value == null) return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (typeof value === "object") {
    if (value instanceof Date) return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE.test(k) ? "[REDACTED]" : redact(v, depth + 1);
    return out;
  }
  if (typeof value === "string" && value.length > 2000) return value.slice(0, 2000) + "…";
  return value;
}

/* ------------------------------------------------------------------- audit */
export async function audit(executor, ctx, event) {
  const row = {
    hospitalId: event.hospitalId ?? ctx?.hospitalId ?? null,
    actorUserId: event.actorUserId ?? ctx?.userId ?? null,
    actorLabel: event.actorLabel ?? ctx?.actorLabel ?? "system",
    action: event.action,
    entityType: event.entityType,
    entityId: event.entityId ? String(event.entityId) : null,
    outcome: event.outcome ?? "SUCCESS",
    details: redact(event.details ?? {}),
    ip: ctx?.ip ?? null,
  };
  await (executor ?? db).insert(auditEvents).values(row);
}

/* ------------------------------------------------------------------ alerts */
// Creates an open alert/escalation, de-duplicated on dedupeKey while unresolved.
export async function raiseNotification(executor, hospitalId, n) {
  await (executor ?? db)
    .insert(notifications)
    .values({
      hospitalId,
      kind: n.kind ?? "ALERT",
      severity: n.severity ?? "WARNING",
      category: n.category,
      title: n.title,
      body: n.body ?? "",
      entityType: n.entityType ?? null,
      entityId: n.entityId ? String(n.entityId) : null,
      dedupeKey: n.dedupeKey ?? null,
    })
    .onConflictDoNothing();
}

/* ---------------------------------------------------------------- settings */
export async function getSettings(hospitalId, executor) {
  const rows = await (executor ?? db).select().from(systemSettings).where(eq(systemSettings.hospitalId, hospitalId));
  const out = { ...DEFAULT_SETTINGS };
  // A value saved before the current limits existed (or written straight to the table) falls back to the default.
  for (const r of rows) if (r.key in DEFAULT_SETTINGS && !checkSettingValue(r.key, r.value, { isDemo: true })) out[r.key] = r.value;
  return out;
}

// Demo mode publishes a shared password for the synthetic demo users, so it is off unless explicitly turned on.
export const demoModeOn = () => process.env.MEDFLOW_DEMO_MODE === "true";
export const autoSeedOn = () => process.env.MEDFLOW_AUTO_SEED === "true";

/* ---------------------------------------------------------- reservations */
// A bed hold counts only until its expires_at. Reads use liveBedReservation; writers call
// expireBedReservations first so an old hold cannot block a new one through the one-active-per-bed index.
export const liveBedReservation = () =>
  and(eq(bedReservations.status, "ACTIVE"), or(isNull(bedReservations.expiresAt), gt(bedReservations.expiresAt, sql`now()`)));

export async function expireBedReservations(executor, hospitalId, { wardId } = {}) {
  const conds = [eq(bedReservations.hospitalId, hospitalId), eq(bedReservations.status, "ACTIVE"), lte(bedReservations.expiresAt, sql`now()`)];
  if (wardId) conds.push(inArray(bedReservations.bedId, (executor ?? db).select({ id: beds.id }).from(beds).where(eq(beds.wardId, wardId))));
  return (executor ?? db).update(bedReservations).set({ status: "EXPIRED", updatedAt: new Date() }).where(and(...conds)).returning({ id: bedReservations.id });
}

/* --------------------------------------------------------------- passwords */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  const [alg, salt, hash] = String(stored).split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, "hex");
  return expected.length === candidate.length && crypto.timingSafeEqual(candidate, expected);
}

/* ---------------------------------------------------------------- sessions */
export const SESSION_COOKIE = "medflow_session";
const IDLE_MINUTES = 60;
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

export async function createSession(userId, ip, hours = 8) {
  const token = crypto.randomBytes(32).toString("base64url");
  await db.insert(sessions).values({
    userId,
    tokenHash: sha256(token),
    expiresAt: new Date(Date.now() + hours * 3600_000),
    ip,
  });
  return { token, maxAge: hours * 3600 };
}

export async function destroySession(token) {
  if (token) await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)));
}

export async function authenticate(token) {
  if (!token) return null;
  const [row] = await db
    .select({
      session: sessions,
      user: users,
      roleKey: roles.key,
      roleName: roles.name,
      roleId: roles.id,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(roles, eq(roles.id, users.roleId))
    .where(and(eq(sessions.tokenHash, sha256(token)), gt(sessions.expiresAt, sql`now()`)));
  if (!row || !row.user.isActive || row.user.deletedAt) return null;
  if (Date.now() - new Date(row.session.lastSeenAt).getTime() > IDLE_MINUTES * 60_000) {
    await db.delete(sessions).where(eq(sessions.id, row.session.id));
    return null;
  }
  if (Date.now() - new Date(row.session.lastSeenAt).getTime() > 60_000) {
    await db.update(sessions).set({ lastSeenAt: new Date() }).where(eq(sessions.id, row.session.id));
  }
  const perms = await db
    .select({ key: permissions.key })
    .from(rolePermissions)
    .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(eq(rolePermissions.roleId, row.roleId));
  return {
    userId: row.user.id,
    hospitalId: row.user.hospitalId,
    email: row.user.email,
    displayName: row.user.displayName,
    role: row.roleKey,
    roleName: row.roleName,
    permissions: perms.map((p) => p.key),
    actorLabel: `${row.user.displayName} (${row.roleKey})`,
  };
}

export async function userHasPermission(executor, userId, permissionKey) {
  const rows = await (executor ?? db)
    .select({ key: permissions.key })
    .from(users)
    .innerJoin(rolePermissions, eq(rolePermissions.roleId, users.roleId))
    .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(and(eq(users.id, userId), eq(users.isActive, true), eq(permissions.key, permissionKey)));
  return rows.length > 0;
}

/* ------------------------------------------------------------ rate limiting */
// In-process fixed-window limiter. Documented limitation: not shared across instances (no Redis here).
const buckets = globalThis.__medflowBuckets ?? (globalThis.__medflowBuckets = new Map());
export function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset < now) {
    b = { count: 0, reset: now + windowMs };
    buckets.set(key, b);
  }
  b.count += 1;
  if (buckets.size > 5000) for (const [k, v] of buckets) if (v.reset < now) buckets.delete(k);
  return { ok: b.count <= limit, retryAfter: Math.ceil((b.reset - now) / 1000) };
}
