import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import session from "express-session";
import { normalizeCfButtonEmail, readCfButtonEmail, receiveCfButtonLogin } from "./cf-button-login";

test("button emails preserve plus tags and reject unresolved templates or malformed input", () => {
  assert.equal(normalizeCfButtonEmail(" Member+Tag@Example.com "), "member+tag@example.com");
  for (const value of [null, {}, [], 123, "", "bad", "{{contact.email_address}}", "<a>@example.com"]) {
    assert.equal(normalizeCfButtonEmail(value), null);
  }
});

test("handoff expires after five minutes and rejects future dates", () => {
  const handoff = { email: "member@example.com", createdAt: 1_000 };
  assert.equal(readCfButtonEmail(handoff, 301_000), handoff.email);
  assert.equal(readCfButtonEmail(handoff, 301_001), null);
  assert.equal(readCfButtonEmail(handoff, 999), null);
  assert.equal(readCfButtonEmail(undefined), null);
});

test("cross-site form submission saves an unprivileged handoff and redirects to a clean URL", async () => {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(session({ secret: "test-only-secret", resave: false, saveUninitialized: false, cookie: { sameSite: "lax" } }));
  app.post("/api/auth/cf-login-button", receiveCfButtonLogin);
  // Read test session only; no corresponding endpoint is added to the app.
  app.get("/test-session", (req, res) => res.json({
    email: readCfButtonEmail(req.session.cfButtonLogin),
    userId: req.session.userId ?? null,
  }));
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const response = await fetch(`${base}/api/auth/cf-login-button`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://members.example.com" },
      body: new URLSearchParams({ email: "Member+Tag@Example.com" }),
      redirect: "manual",
    });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), "/cf-login");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    const cookie = response.headers.get("set-cookie")!;
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    const context = await fetch(`${base}/test-session`, { headers: { Cookie: cookie.split(";")[0] } });
    assert.deepEqual(await context.json(), { email: "member+tag@example.com", userId: null });

    for (const email of ["", "{{contact.email_address}}"]) {
      const invalid = await fetch(`${base}/api/auth/cf-login-button`, {
        method: "POST",
        body: new URLSearchParams({ email }),
        redirect: "manual",
      });
      assert.equal(invalid.status, 303);
      assert.equal(invalid.headers.get("location"), "/cf-login?error=missing_email");
      assert.equal(invalid.headers.get("set-cookie"), null);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test("a session storage failure does not continue the handoff", () => {
  const req = { body: { email: "member@example.com" }, session: { save: (callback: (error: Error) => void) => callback(new Error("unavailable")) } };
  const headers: Record<string, string> = {};
  let redirect: unknown;
  const res = {
    setHeader: (name: string, value: string) => { headers[name] = value; },
    redirect: (status: number, location: string) => { redirect = { status, location }; },
  };
  receiveCfButtonLogin(req as any, res as any, () => {});
  assert.deepEqual(redirect, { status: 303, location: "/cf-login?error=server_error" });
});
