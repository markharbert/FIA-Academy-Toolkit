---
name: Pooled advisory lock safety
description: Why pooled advisory locks must not block while protected work acquires additional pooled connections.
---

When protected work queries through the shared database pool rather than its lock-holding connection, acquire advisory locks nonblockingly. On contention, release the connection before any bounded retry delay, or return a retryable response.

**Why:** Blocking waiters each occupy a pooled connection. Enough overlapping requests can consume the whole pool while the lock owner waits for another connection to perform its work, preventing any request from finishing.

**How to apply:** Release contending connections promptly and preserve the lock owner's finally-based unlock. Regression tests should exceed the pool's connection limit and issue both protected and unrelated queries while the owner holds its lock.
