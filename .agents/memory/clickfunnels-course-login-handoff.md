---
name: ClickFunnels course login handoff
description: Authentication boundary for sending signed-in site members into the ClickFunnels customer course area.
---

Use this site as the member-facing login hub. A signed-in site member can launch the ClickFunnels Customer Center through a server-generated SSO link without maintaining separate ClickFunnels credentials. Do not require the local main-course enrollment flag for this handoff; ClickFunnels remains responsible for determining which courses the contact can access.

**Why:** The intended experience is one login maintained on this site, while ClickFunnels hosts separately managed one-off course access behind the scenes. Members are ClickFunnels customer contacts, not ClickFunnels funnel-builder software users.

**How to apply:** Keep SSO generation server-side, use the dedicated Customer Center JWT secret, and trim surrounding whitespace before signing because copied secrets can contain an invisible trailing newline and HMAC keys are byte-exact. Include every required claim (`sub`, `nbf`, `exp`, and `iat`). When a custom Customer Center domain exists, use that exact domain—including `www`—for the SSO URL, JWT subject, and redirect; keep the canonical workspace domain separate for API calls. Identify the contact by the signed-in member's email and leave enrollment decisions to ClickFunnels.

## ClickFunnels members-area button into the Toolkit

The user wants to keep the existing enrollment-checked email shortcut, but remove ordinary hover previews and right-click copy-link access. They explicitly understand this is cosmetic concealment, not stronger identity verification. Do not replace this experience with emailed login links; the user rejected those as too many steps. Keep the visible button a native ClickFunnels Button element, not a custom HTML button, so they can maintain its appearance in the editor.

**Why:** Members should click a button inside the ClickFunnels members dashboard without another login step, while retaining the current active-membership check. The user finds a native ClickFunnels button easier to maintain.

**How to apply:** Keep this inbound shortcut separate from the outbound signed SSO described above. Use a top-level form submission rather than an email-bearing hyperlink. ClickFunnels custom HTML does not substitute merge tags by default: enable **Dynamically Populated** in the HTML/JS element’s Advanced settings and verify on the published, signed-in members page. Never suggest embedding the Customer Center signing secret in browser code.