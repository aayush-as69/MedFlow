import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

const globalForDb = globalThis;

function getPool() {
  if (!globalForDb.__medflowPool) {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required");
    }
    globalForDb.__medflowPool = new Pool({ connectionString: databaseUrl, max: 20 });
  }
  return globalForDb.__medflowPool;
}

// Lazy so `next build` can import route modules without a live connection.
let _db;
export function getDb() {
  if (!_db) _db = drizzle(getPool(), { schema });
  return _db;
}

export const db = new Proxy(
  {},
  {
    get(_t, prop) {
      const real = getDb();
      const v = real[prop];
      return typeof v === "function" ? v.bind(real) : v;
    },
  },
);

export { schema };
