import type { RequestHandler } from "express";

const HANDOFF_LIFETIME_MS = 5 * 60 * 1000;

declare module "express-session" {
  interface SessionData {
    cfButtonLogin?: { email: string; createdAt: number };
  }
}

export function normalizeCfButtonEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254 || /[{}<>]/.test(email) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

export function readCfButtonEmail(
  handoff: { email: string; createdAt: number } | undefined,
  now = Date.now(),
): string | null {
  if (!handoff || now < handoff.createdAt || now - handoff.createdAt > HANDOFF_LIFETIME_MS) return null;
  return normalizeCfButtonEmail(handoff.email);
}

// This is a presentation/privacy handoff, NOT a signed ClickFunnels identity.
// The existing enrollment-checked login handler still performs authentication.
export const receiveCfButtonLogin: RequestHandler = (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  const email = normalizeCfButtonEmail(req.body?.email);
  if (!email) return res.redirect(303, "/cf-login?error=missing_email");

  req.session.cfButtonLogin = { email, createdAt: Date.now() };
  req.session.save((error) => {
    if (error) return res.redirect(303, "/cf-login?error=server_error");
    res.redirect(303, "/cf-login");
  });
};
