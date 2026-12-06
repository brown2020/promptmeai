/* global process, Buffer */
// Signed-in UI gate on the deployed Vercel preview: real Firebase Auth, real
// login form, real server actions. The app has no session-protected API
// routes; its auth boundary is verifyAuth() in server actions, so those are
// called directly (ids read from this build's chunks) with no session, a
// forged token, and the real session cookie.
// Never skips: missing E2E_* secrets fail. Secret values are never logged.
// Never types a prompt (no AI spend) and never opens /payment-attempt (no Stripe).
import { test, expect } from "@playwright/test";

const base = (process.env.PREVIEW_URL || "").replace(/\/$/, "");
const email = process.env.E2E_EMAIL?.trim() || "";
const password = process.env.E2E_PASSWORD || "";

// A declined consent cookie hides the banner (it can cover buttons) without starting analytics.
const consentCookie = () => ({ name: "CookieConsent", value: "false", url: base });

/** Collects 5xx responses from the preview so any server error fails the check. */
function watchServerErrors(page) {
  const errors = [];
  page.on("response", (res) => {
    if (res.status() >= 500 && res.url().startsWith(base)) errors.push(`${res.status()} ${new URL(res.url()).pathname}`);
  });
  return errors;
}

function decodeJwtPayload(token) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/** HttpOnly cookies that carry a Firebase ID token for the E2E account. */
async function firebaseSessionCookies(context) {
  return (await context.cookies(base)).filter((c) => {
    if (!c.httpOnly) return false;
    const payload = decodeJwtPayload(c.value);
    return (
      typeof payload?.iss === "string" &&
      payload.iss.startsWith("https://securetoken.google.com/") &&
      String(payload.email || "").toLowerCase() === email.toLowerCase()
    );
  });
}

let actionIds;

/** Server action ids for this build, read from the client chunks the login page loads. */
async function serverActionIds(browser) {
  if (actionIds) return actionIds;
  const context = await browser.newContext();
  const page = await context.newPage();
  const scripts = new Set();
  page.on("response", (res) => {
    if (res.url().startsWith(base) && res.url().endsWith(".js")) scripts.add(res.url());
  });
  await page.goto(base + "/login");
  await page.locator("#auth-email").waitFor({ timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  const ids = {};
  for (const url of scripts) {
    const source = await (await fetch(url)).text();
    for (const m of source.matchAll(/"([0-9a-f]{40,})",\w+\.callServer,[^,]*,\w+\.findSourceMapURL,"(\w+)"\)/g)) ids[m[2]] = m[1];
  }
  await context.close();
  expect(Object.keys(ids), "server action ids found in the login page chunks").toEqual(
    expect.arrayContaining(["ensureProfile", "establishSession"])
  );
  actionIds = ids;
  return ids;
}

/** Calls a server action the way the Next client does, with an optional Cookie header. */
async function callServerAction(id, args, cookie) {
  const res = await fetch(base + "/settings", {
    method: "POST",
    headers: {
      "Next-Action": id,
      Accept: "text/x-component",
      "Content-Type": "text/plain;charset=UTF-8",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(args),
    redirect: "manual",
  });
  return { status: res.status, body: await res.text(), setCookie: res.headers.get("set-cookie") };
}

// A thrown server action answers 500 with an error row; a successful one answers 200 without it.
const rejected = (r) => r.status === 500 && /^\d+:E\{"digest"/m.test(r.body);
const accepted = (r) => r.status === 200 && !/^\d+:E\{/m.test(r.body);

test.beforeAll(() => {
  expect(base, "PREVIEW_URL is not set").not.toBe("");
  const missing = ["E2E_EMAIL", "E2E_PASSWORD"].filter((k) => !process.env[k]?.trim());
  expect(missing, "required E2E secrets are missing (set them as repo secrets)").toEqual([]);
});

test.describe("signed out", () => {
  for (const path of ["/chat", "/settings"]) {
    test(`signed-out visit to ${path} is sent to /login?next=${path}`, async ({ browser }) => {
      const context = await browser.newContext();
      await context.addCookies([consentCookie()]);
      const page = await context.newPage();
      const serverErrors = watchServerErrors(page);

      await page.goto(base + path);
      await page.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
      expect(new URL(page.url()).searchParams.get("next")).toBe(path);
      await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 20_000 });
      await expect(page.locator("#auth-email")).toBeVisible();
      await expect(page.getByRole("heading", { name: "My Chats" })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Account Settings" })).toHaveCount(0);
      expect(await firebaseSessionCookies(context)).toHaveLength(0);
      expect(serverErrors, "5xx responses from the preview").toEqual([]);
      await context.close();
    });
  }

  test("establishSession server action rejects an invalid ID token and sets no cookie", async ({ browser }) => {
    const { establishSession } = await serverActionIds(browser);
    const res = await callServerAction(establishSession, ["not-a-firebase-id-token"]);
    expect(rejected(res), `establishSession answered ${res.status}`).toBe(true);
    expect(res.setCookie).toBeNull();
  });

  test("ensureProfile server action rejects a caller with no session cookie", async ({ browser }) => {
    const { ensureProfile } = await serverActionIds(browser);
    const res = await callServerAction(ensureProfile, []);
    expect(rejected(res), `ensureProfile answered ${res.status}`).toBe(true);
  });
});

test.describe("signed in", () => {
  test.describe.configure({ mode: "serial" });

  let context;
  let page;
  let serverErrors;

  test.beforeAll(async ({ browser }) => {
    await serverActionIds(browser);
    context = await browser.newContext();
    await context.addCookies([consentCookie()]);
    page = await context.newPage();
    serverErrors = watchServerErrors(page);
    consoleErrors = [];
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text());
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message}`));
    const started = Date.now();
    timeline = [];
    const label = (req) => {
      const action = req.headers()["next-action"];
      const name = action && Object.entries(actionIds || {}).find(([, id]) => id === action)?.[0];
      return `${req.method()} ${new URL(req.url()).pathname}${action ? ` action=${name || action.slice(0, 8)}` : ""}`;
    };
    const tracked = (req) => req.url().startsWith(base) && (req.headers()["next-action"] || req.url().includes("/api/auth/"));
    page.on("request", (req) => {
      if (tracked(req)) timeline.push(`${Date.now() - started}ms sent ${label(req)}`);
    });
    page.on("requestfinished", async (req) => {
      if (tracked(req)) timeline.push(`${Date.now() - started}ms done ${label(req)} ${(await req.response())?.status()}`);
    });
    page.on("requestfailed", (req) => {
      if (tracked(req)) timeline.push(`${Date.now() - started}ms failed ${label(req)} ${req.failure()?.errorText}`);
    });
  });

  let consoleErrors;
  let timeline;

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status !== testInfo.expectedStatus) {
      // Diagnostics only. The account email and any JWT are redacted.
      const redact = (s) =>
        (email ? s.split(email).join("<E2E_EMAIL>") : s).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<JWT>").slice(0, 400);
      const notices = await page.locator('[role="status"], [role="alert"]').allTextContents().catch(() => []);
      process.stdout.write(
        `\nDiagnostics for "${testInfo.title}" at ${new URL(page.url()).pathname}\n` +
          `  notices: ${JSON.stringify(notices.map(redact).filter(Boolean))}\n` +
          consoleErrors.slice(-15).map((m) => `  console: ${redact(m)}\n`).join("") +
          timeline.slice(-40).map((t) => `  network: ${t}\n`).join("")
      );
    }
    expect(serverErrors, "5xx responses from the preview").toEqual([]);
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("signs in through the login form, returns to next=/settings, and the server sets the HttpOnly session cookie", async () => {
    await page.goto(`${base}/login?next=${encodeURIComponent("/settings")}`);
    await page.locator("#auth-email").fill(email);
    await page.locator("#auth-password").fill(password);
    await page.locator('form button[type="submit"]').click();

    const authError = page.locator("#auth-error");
    const settingsHeading = page.getByRole("heading", { name: "Account Settings" });
    await expect(authError.or(settingsHeading)).toBeVisible({ timeout: 45_000 });
    if (await authError.isVisible()) throw new Error(`login form showed an error: ${await authError.textContent()}`);
    expect(new URL(page.url()).pathname).toBe("/settings");
    // establishSession sets this cookie only after the Admin SDK verifies the ID token.
    await expect.poll(async () => (await firebaseSessionCookies(context)).length, { timeout: 15_000 }).toBe(1);
  });

  test("/settings shows the account's credits, payment history and sign-out", async () => {
    await expect(page.getByRole("heading", { name: "Account Settings" })).toBeVisible({ timeout: 20_000 });
    // Rendered only after ensureProfile (verifyAuth) succeeds and the Firestore profile loads.
    await expect(page.getByText(/^[\d,]+ of [\d,]+ credits left/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("progressbar", { name: "Credits remaining" })).toBeVisible();
    // Payment history resolves from Firestore under the user's rules (rows or the empty message).
    const history = page.getByRole("region", { name: "Payment history", exact: true });
    await expect(history).toBeVisible({ timeout: 30_000 });
    await expect(history.locator("tbody tr").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign Out" })).toBeVisible();
    await expect(page.getByText("Failed to load profile")).toHaveCount(0);
  });

  test("ensureProfile accepts the real session cookie and rejects the same token with a forged signature", async ({ browser }) => {
    const { ensureProfile } = await serverActionIds(browser);
    const [session] = await firebaseSessionCookies(context);
    expect(session, "session cookie after sign-in").toBeTruthy();
    const [header, payload] = session.value.split(".");
    const forged = `${header}.${payload}.${Buffer.from("forged-signature").toString("base64url")}`;

    const real = await callServerAction(ensureProfile, [], `${session.name}=${session.value}`);
    expect(accepted(real), `ensureProfile with the session answered ${real.status}`).toBe(true);
    const fake = await callServerAction(ensureProfile, [], `${session.name}=${forged}`);
    expect(rejected(fake), `ensureProfile with a forged token answered ${fake.status}`).toBe(true);
  });

  test("/chat on a fresh page load restores the session and shows My Chats and the prompt box", async () => {
    await page.goto(base + "/chat");
    await expect(page.getByRole("heading", { name: "My Chats" })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("#chat-prompt")).toBeVisible();
    await expect(page.getByRole("button", { name: "Start new chat" })).toBeVisible();
    // The chat list leaves its spinner only after the user's chats load from Firestore.
    await expect(page.getByText("Preparing your content…")).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByText("Failed to load chats")).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe("/chat");
    await expect(page.locator("#auth-email")).toHaveCount(0);
  });

  test("signed-in visit to /login is sent on to /chat", async () => {
    await page.goto(base + "/login");
    await page.waitForURL((url) => url.pathname === "/chat", { timeout: 30_000 });
    await expect(page.getByRole("heading", { name: "My Chats" })).toBeVisible({ timeout: 30_000 });
  });

  test("Sign out clears the session cookie and /chat is blocked again", async () => {
    await page.goto(base + "/settings");
    await page.getByRole("button", { name: "Sign Out" }).click();
    await page.waitForURL((url) => url.pathname === "/", { timeout: 30_000 });
    await expect.poll(async () => (await firebaseSessionCookies(context)).length, { timeout: 15_000 }).toBe(0);

    await page.goto(base + "/chat");
    await page.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
    expect(new URL(page.url()).searchParams.get("next")).toBe("/chat");
    await expect(page.getByRole("heading", { name: "My Chats" })).toHaveCount(0);
  });
});
