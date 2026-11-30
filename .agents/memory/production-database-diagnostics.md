---
name: Production database diagnostic limits
description: Why read-only production SQL cannot establish primary connection health.
---

Treat production SQL diagnostic results as replica-local unless the actual
connection target is independently established.

**Why:** An investigation of intermittent background authentication failures
received `pg_is_in_recovery() = true` and a freshly started read replica from
the production SQL tool. Its low connection count and clean session statistics
could not explain the app's connection path to the primary.

**How to apply:** Check recovery/target identity before interpreting
`pg_stat_activity`, server start time, connection limits or session counters.
Use deployment errors and primary/provider diagnostics to investigate the app's
actual authentication path. Never use a healthy diagnostic replica to rule out
primary saturation or connectivity trouble.
