---
name: Google Postmaster API compatibility
description: Production sync failure caused by Google's retirement of the legacy API, not necessarily revoked authorization.
---

Google retired the Postmaster Tools API version used by the legacy integration. Its supported v2 API changes the data model and query methods; this is not merely a version-string replacement.

**Why:** Production logs on 2026-11-13 explicitly reported "This version of the Postmaster Tools API is no longer supported." Google's official migration guide replaces trafficStats listing with domainStats queries. Reconnecting Google alone does not repair an unsupported API.

**How to apply:** Consult Google's current Postmaster migration documentation before changing the provider integration. Preserve cached history on fetch errors and distinguish retired API, disabled service, domain access, and OAuth scope errors; HTTP 403 alone does not establish missing consent.
