---
name: Google Postmaster API compatibility
description: Production sync failure caused by Google's retirement of the legacy API, not necessarily revoked authorization.
---

Google retired the Postmaster Tools API version used by the legacy integration. Its supported v2 API changes the data model and query methods; this is not merely a version-string replacement.

**Why:** Production logs on 2026-11-13 explicitly reported "This version of the Postmaster Tools API is no longer supported." Google's official migration guide replaces trafficStats listing with domainStats queries. Reconnecting Google alone does not repair an unsupported API.

**How to apply:** Consult Google's current Postmaster migration documentation before changing the provider integration. Preserve cached history on fetch errors and distinguish retired API, disabled service, domain access, and OAuth scope errors; HTTP 403 alone does not establish missing consent.

The v2 migration requires new domain and traffic permissions, and Google no longer exposes the old domain/IP reputation ratings. Existing authorization alone cannot be assumed sufficient.

**Why:** Google's v2 discovery schema and migration documentation describe new scopes and metric queries without the legacy rating fields. Treating missing ratings as current values would mislead members.

**How to apply:** Ask existing connections to grant the updated permissions, keep reconnect separate from destructive disconnect, retain historical ratings with clear labels, and distinguish unavailable metrics from zero.

Safe error handling must retain structured diagnostic identifiers, not just a generic error code.

**Why:** After a production reconnect, logging only `SYNC_UNAVAILABLE` concealed the new failure and made it impossible to distinguish an invalid query from a Google service failure without another publish.

**How to apply:** Keep HTTP status, Google status/reason identifiers, schema field paths, and the failing API stage. Never log full Google request/error objects, OAuth headers, tokens, or raw provider messages.

Live v2 statistics queries must stay within the recent 120-day history window; do not request 180 days from Google or split that older period into shorter requests.

**Why:** Read-only live API comparisons returned HTTP 400 `INVALID_ARGUMENT` for both a 180-day range and a shorter interval beginning 179 days ago. Full metrics queries beginning 119 days ago succeeded across the connected account's domains, including populated and paginated results.

**How to apply:** Fetch the latest 120 calendar dates, merge them into saved history, and retain older cached dates for longer chart ranges. Mocked schema tests alone do not validate provider retention limits.
