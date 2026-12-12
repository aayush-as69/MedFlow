// Drizzle Kit configuration. The connection string always comes from the environment so that
// local runs, CI and containers each talk to their own database.
const offline = process.argv.some((a) => a === "generate" || a === "check");
if (!process.env.DATABASE_URL && !offline) {
  throw new Error("DATABASE_URL is required for drizzle-kit (see .env.example)");
}

const config = {
  dialect: "postgresql",
  schema: "./src/db/schema.js",
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_URL },
};

export default config;
