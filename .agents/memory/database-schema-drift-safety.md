---
name: Database schema drift safety
description: Safely handling development schema changes when Drizzle does not describe every existing database object.
---

Do not assume an unrestricted Drizzle schema push is additive or safe in this project. Inspect its proposed changes; never approve unrelated drops or truncations.

**Why:** The database includes populated runtime-managed tables and columns outside the Drizzle schema. An attempted additive change revealed that a full push also proposed deleting unrelated application data. Choosing not to truncate during uniqueness prompts does not make the final diff safe.

**How to apply:** Stop any push that includes unrelated destructive statements. Apply only the reviewed additive development change through the development database tools if needed, and flag the schema drift for reconciliation. Keep production schema changes with Publish; do not add startup or deployment migration workarounds.
