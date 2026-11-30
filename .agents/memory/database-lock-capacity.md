---
name: Database advisory-lock capacity
description: Avoid connection-pool deadlocks and lost administrative intent under background work.
---

A request waiting for an advisory lock must not reserve a pooled database connection if the lock owner needs additional connections to finish. Persist user-requested background actions before trying the worker lock, and distinguish requested generations from completed generations.

**Why:** Concurrent video saves can fill the pool with lock waiters and prevent the lock owner's storage query from finishing. A subtitle removal arriving during an upload can also be lost if a busy lock is treated as successful completion.

**How to apply:** Use nonblocking lock attempts, release unsuccessful attempts before waiting, and bound retries. For durable work, acknowledge a queued action as pending until its own generation has completed; an older worker must not acknowledge a newer action.
