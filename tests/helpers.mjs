// Minimal HTTP client for integration tests (Node 22, built-in fetch).
export const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3111";
export const PASSWORD = "medflow-demo";
export const USERS = {
  admin: "admin@demo.medflow.test",
  beds: "beds@demo.medflow.test",
  nursing: "nursing@demo.medflow.test",
  equipment: "equipment@demo.medflow.test",
  transfers: "transfers@demo.medflow.test",
  discharge: "discharge@demo.medflow.test",
  auditor: "auditor@demo.medflow.test",
};

export async function client(email, password = PASSWORD) {
  let cookie = "";
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(`${BASE}/api${path}`, {
      method,
      headers: { "content-type": "application/json", "x-medflow-csrf": "1", ...(cookie ? { cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get("set-cookie");
    if (set && set.includes("medflow_session=") && !set.includes("Max-Age=0")) cookie = set.split(";")[0];
    let json = null;
    try { json = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: json };
  };
  const api = { raw: call, get: (p, h) => call("GET", p, undefined, h), post: (p, b = {}, h) => call("POST", p, b, h), patch: (p, b, h) => call("PATCH", p, b, h), put: (p, b, h) => call("PUT", p, b, h) };
  const r = await api.post("/auth/login", { email, password });
  if (r.status !== 200) throw new Error(`login failed for ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  return api;
}

export const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
