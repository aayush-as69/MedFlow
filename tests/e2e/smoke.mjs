// Browser smoke/e2e test (Playwright, a dev dependency). Needs a server started in demo mode
// (MEDFLOW_DEMO_MODE=true, MEDFLOW_AUTO_SEED=true). Run with:
//   npx playwright install chromium
//   BASE_URL=http://127.0.0.1:3111 npm run test:e2e
import assert from "node:assert/strict";
import { chromium } from "playwright";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3111";
const SHOTS = process.env.SHOTS_DIR ?? "/tmp/medflow-shots";
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };

const browser = await chromium.launch();
async function session(email) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(`console: ${m.text()}`));
  await page.goto(`${BASE}/login`);
  await page.waitForLoadState("networkidle");
  await page.fill("#email", email);
  await page.fill("#password", "medflow-demo");
  await page.click("button:has-text('Sign in')");
  await page.waitForURL(`${BASE}/`);
  await page.waitForSelector("h1");
  return { page, errors, ctx };
}

// 1. Login form validation + failure state
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`);
  await page.waitForLoadState("networkidle");
  await page.click("button:has-text('Sign in')");
  check("login: empty submit shows field validation", (await page.locator("[role=alert]").count()) >= 2);
  await page.fill("#email", "admin@demo.medflow.test");
  await page.fill("#password", "wrong-password");
  await page.click("button:has-text('Sign in')");
  await page.waitForSelector("text=Invalid email or password");
  check("login: bad credentials show a generic error", true);
  await ctx.close();
}

// 2. Admin: every module renders without runtime errors; basic a11y structure
{
  const { page, errors, ctx } = await session("admin@demo.medflow.test");
  const pages = ["/", "/beds", "/staff", "/equipment", "/transfers", "/discharge", "/agents", "/verification", "/alerts", "/analytics", "/admin/users", "/admin/settings", "/demo"];
  for (const p of pages) {
    await page.goto(`${BASE}${p}`);
    await page.waitForSelector("h1");
    await page.waitForLoadState("networkidle");
    const loading = await page.locator("[role=status]:has-text('Loading')").count();
    const alerts = await page.locator("main [role=alert]").count();
    const unnamed = await page.$$eval("button", (bs) => bs.filter((b) => !(b.textContent || "").trim() && !b.getAttribute("aria-label")).length);
    const landmarks = await page.locator("main#main").count();
    check(`admin ${p}: renders (no spinner stuck, no error box, named buttons, main landmark)`, loading === 0 && alerts === 0 && unnamed === 0 && landmarks === 1, `loading=${loading} alerts=${alerts} unnamedButtons=${unnamed}`);
    if (["/", "/beds", "/agents", "/analytics"].includes(p)) await page.screenshot({ path: `${SHOTS}/admin${p === "/" ? "-dashboard" : p.replace("/", "-")}.png`, fullPage: true });
  }
  // dark theme
  await page.goto(`${BASE}/`);
  await page.click("button[aria-label='Switch to dark theme']");
  check("theme: dark mode toggles class", await page.evaluate(() => document.documentElement.classList.contains("dark")));
  await page.screenshot({ path: `${SHOTS}/admin-dashboard-dark.png`, fullPage: true });
  // Demo scenario A through the UI
  await page.goto(`${BASE}/demo`);
  await page.click("text=Scenario A").catch(() => {});
  await page.locator("button:has-text('Run scenario')").first().click();
  await page.waitForSelector("text=ALL CHECKS PASSED", { timeout: 20000 });
  check("demo lab: scenario A runs from the UI and passes", true);
  check("admin: no console/page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await ctx.close();
}

// 3. Role restrictions in the UI
{
  const { page, errors, ctx } = await session("auditor@demo.medflow.test");
  const nav = await page.locator("nav[aria-label=Primary] a").allInnerTexts();
  check("auditor: no admin/demo navigation", !nav.some((t) => /Users|Configuration|Demo/.test(t)), nav.join(", "));
  await page.goto(`${BASE}/admin/users`);
  await page.waitForSelector("text=cannot view");
  check("auditor: direct URL to admin page shows access denied", true);
  await page.goto(`${BASE}/agents`);
  await page.waitForSelector("h1");
  check("auditor: cannot start workflows", (await page.locator("button:has-text('Start workflow')").count()) === 0);
  await page.goto(`${BASE}/beds`);
  await page.waitForSelector("h1");
  await page.locator("button[aria-label*='available']").first().click();
  check("auditor: bed dialog offers no reserve action", (await page.locator("button:has-text('Verify & reserve')").count()) === 0);
  await page.goto(`${BASE}/verification`);
  await page.click("button:has-text('Audit trail')");
  await page.waitForSelector("table");
  check("auditor: audit trail visible", true);
  check("auditor: no console/page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await ctx.close();
}

// 4. Approval flow in the UI: coordinator starts a bed workflow, admin approves it
{
  const bc = await session("beds@demo.medflow.test");
  await bc.page.goto(`${BASE}/agents`);
  await bc.page.click("button:has-text('Start workflow')");
  await bc.page.selectOption("dialog select >> nth=0", "BED_ASSIGNMENT");
  await bc.page.click("dialog button:has-text('Start workflow')");
  await bc.page.waitForURL(/\/agents\/[0-9a-f-]{36}/, { timeout: 20000 });
  // The app navigates client-side and the success toast also says "AWAITING APPROVAL",
  // so wait for the execution page itself (its dependency graph) before checking.
  await bc.page.waitForSelector("svg[aria-label='Task dependency graph']", { timeout: 20000 }).catch(() => {});
  await bc.page.waitForSelector("text=AWAITING APPROVAL");
  const url = bc.page.url();
  check("approval flow: workflow reaches AWAITING_APPROVAL with dependency graph", (await bc.page.locator("svg[aria-label='Task dependency graph']").count()) === 1);
  await bc.page.screenshot({ path: `${SHOTS}/execution-detail.png`, fullPage: true });
  await bc.page.click("button:has-text('Approve')");
  await bc.page.waitForSelector("text=Approver", { timeout: 3000 }).catch(() => {});
  await bc.page.waitForTimeout(800);
  check("approval flow: requester cannot approve own workflow (four-eyes)", (await bc.page.locator("text=COMMITTED").count()) === 0);
  const ad = await session("admin@demo.medflow.test");
  await ad.page.goto(url);
  await ad.page.waitForSelector("button:has-text('Approve')");
  await ad.page.click("button:has-text('Approve')");
  await ad.page.waitForSelector("text=COMMITTED", { timeout: 15000 });
  check("approval flow: second person approves and the commit completes", true);
  check("approval flow: no console/page errors", ad.errors.length === 0 && bc.errors.filter((e) => !/403/.test(e)).length === 0, [...ad.errors, ...bc.errors].slice(0, 3).join(" | "));
  await bc.ctx.close();
  await ad.ctx.close();
}

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} browser checks passed`);
process.exit(failed.length ? 1 : 0);
