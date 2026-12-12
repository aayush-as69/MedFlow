import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { ApiError, SESSION_COOKIE, audit, authenticate, rateLimit } from "./core";

const routes = [];

export function route(method, pattern, opts, handler) {
  const keys = [];
  const re = new RegExp(
    "^" +
      pattern.replace(/:[a-zA-Z]+/g, (m) => {
        keys.push(m.slice(1));
        return "([^/]+)";
      }) +
      "$",
  );
  routes.push({ method, re, keys, opts: opts ?? {}, handler });
}

export function parse(schema, data) {
  try {
    return schema.parse(data);
  } catch (e) {
    if (e instanceof ZodError) {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalid input", e.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
    }
    throw e;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function errorResponse(e, requestId) {
  if (e instanceof ApiError) {
    return NextResponse.json({ error: { code: e.code, message: e.message, details: e.details ?? null, requestId } }, { status: e.status });
  }
  // eslint-disable-next-line no-console
  console.error(JSON.stringify({ level: "error", requestId, message: String(e?.message ?? e), stack: String(e?.stack ?? "").split("\n").slice(0, 4) }));
  return NextResponse.json({ error: { code: "INTERNAL_ERROR", message: "Unexpected server error", requestId } }, { status: 500 });
}

export async function dispatch(req, paramsPromise) {
  const started = Date.now();
  const requestId = crypto.randomUUID();
  const { path = [] } = await paramsPromise;
  const pathname = "/" + path.join("/");
  const method = req.method;
  const ip = (req.headers.get("x-forwarded-for") ?? "local").split(",")[0].trim();
  let user = null;
  try {
    const found = routes.find((r) => r.method === method && r.re.test(pathname));
    if (!found) {
      if (routes.some((r) => r.re.test(pathname))) throw new ApiError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      throw new ApiError(404, "NOT_FOUND", "Unknown API route");
    }
    const m = pathname.match(found.re);
    const params = {};
    found.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
    for (const [k, v] of Object.entries(params)) {
      if (/id$/i.test(k) && !UUID.test(v)) throw new ApiError(400, "VALIDATION_ERROR", `Invalid ${k}`);
    }

    // CSRF defence in depth: SameSite=Strict cookie + custom header + same-origin check on mutations.
    if (method !== "GET" && !found.opts.noCsrf) {
      if (req.headers.get("x-medflow-csrf") !== "1") throw new ApiError(403, "CSRF", "Missing CSRF header");
      const origin = req.headers.get("origin");
      const host = req.headers.get("host");
      if (origin && host && new URL(origin).host !== host) throw new ApiError(403, "CSRF", "Cross-origin request blocked");
    }

    const rl = rateLimit(`ip:${ip}`, 600, 60_000);
    if (!rl.ok) throw new ApiError(429, "RATE_LIMITED", `Too many requests. Retry in ${rl.retryAfter}s`);

    if (!found.opts.public) {
      const token = req.cookies.get(SESSION_COOKIE)?.value;
      user = await authenticate(token);
      if (!user) throw new ApiError(401, "UNAUTHENTICATED", "Authentication required");
      const perm = found.opts.perm;
      const allowed = !perm || (Array.isArray(perm) ? perm.some((p) => user.permissions.includes(p)) : user.permissions.includes(perm));
      if (!allowed) {
        await audit(null, { ...user, ip }, { action: "authz.denied", entityType: "api", entityId: `${method} ${pathname}`, outcome: "DENIED", details: { required: perm } });
        throw new ApiError(403, "FORBIDDEN", "You do not have permission to perform this action");
      }
    }

    let body = {};
    if (method !== "GET" && method !== "DELETE") {
      const text = await req.text();
      if (text.length > 200_000) throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          throw new ApiError(400, "INVALID_JSON", "Body must be valid JSON");
        }
      }
    }
    const ctx = {
      req,
      user,
      userId: user?.userId,
      hospitalId: user?.hospitalId,
      actorLabel: user?.actorLabel,
      params,
      query: Object.fromEntries(req.nextUrl.searchParams),
      body,
      ip,
      requestId,
      idempotencyKey: req.headers.get("idempotency-key") || null,
    };
    const result = await found.handler(ctx);
    if (result instanceof Response) return result;
    const res = NextResponse.json(result ?? { ok: true });
    res.headers.set("x-request-id", requestId);
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) {
    const res = errorResponse(e, requestId);
    res.headers.set("cache-control", "no-store");
    return res;
  } finally {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ level: "info", msg: "http", requestId, method, path: pathname, userId: user?.userId ?? null, ms: Date.now() - started }));
  }
}
