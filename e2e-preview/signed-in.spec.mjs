/* global process, Buffer */
// Signed-in UI gate on the deployed Vercel preview: real Firebase Auth, real
// login form, real server actions. The app has no session-protected API
// routes, so the server side is covered through the pages that depend on it:
// /settings only shows credits after the ensureProfile server action passes
// verifyAuth() against the HttpOnly session cookie.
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
});

test.describe("signed in", () => {
  test.describe.configure({ mode: "serial" });

  let context;
  let page;
  let serverErrors;

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    await context.addCookies([consentCookie()]);
    page = await context.newPage();
    serverErrors = watchServerErrors(page);
    consoleErrors = [];
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text());
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message}`));
  });

  let consoleErrors;

  test.afterEach(async ({}, testInfo) => {
    if (testInfo.status !== testInfo.expectedStatus) {
      // Diagnostics only. The account email and any JWT are redacted.
      const redact = (s) =>
        (email ? s.split(email).join("<E2E_EMAIL>") : s).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<JWT>").slice(0, 400);
      const notices = await page.locator('[role="status"], [role="alert"]').allTextContents().catch(() => []);
      process.stdout.write(
        `\nDiagnostics for "${testInfo.title}" at ${new URL(page.url()).pathname}\n` +
          `  notices: ${JSON.stringify(notices.map(redact).filter(Boolean))}\n` +
          consoleErrors.slice(-15).map((m) => `  console: ${redact(m)}\n`).join("")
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
