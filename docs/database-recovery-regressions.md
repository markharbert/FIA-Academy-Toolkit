# Network-free background database recovery regressions

Run:

```sh
npm run test:database-recovery
```

This suite needs no database, credentials, media files, or external services.
Its dedicated Vitest configuration selects only the recovery tests, not the
older database-backed server tests. The worker modules themselves are imported
with their normal startup and interval functions; no production test hooks or
retry logic were added. Fake timers control polling, and explicit promise gates
control connection and transcription completion without wall-clock sleeps.

## What is exercised

- The installed `pg.Pool`, with an in-memory wire client, removes a connection
  slot after an `Authentication timed out` / SQLSTATE `08P01` handshake failure.
  Later queries create fresh clients.
- Pending acquisition recovers after a failed handshake. With a **test-only**
  50 ms acquisition bound, a waiter times out at the bound, leaves the queue,
  and cannot execute later when capacity becomes available.
- An idle client's error reaches a **test-only** pool listener, removes that
  client, and permits a replacement connection.
- The transcript index resets its `working` guard after startup and interval
  acquisition failures. Neither slow connection acquisition nor a held
  transaction permits overlapping index drains. Explicit transaction checkout
  failure, transaction rollback/release, and failure-status acquisition failure
  are covered separately. Subsequent pending work is indexed.
- The replay transcription worker recovers from startup and interval claim
  acquisition failures without consuming video slots. Polling can fill the
  remaining slot while an earlier transcription is in flight. Repeated polls
  with both slots occupied do not make duplicate external transcription calls.
  A replay with an existing transcript completes without any external work.
- Each test asserts no waiting or checked-out pool slots remain, then closes
  its pool and verifies zero slots. Worker intervals and mocks are cleared.

All SQL is intercepted by in-memory handlers and never sent to a database. Storage, media extraction,
filesystem operations, Vimeo, AI, and shared transcription coordination are
mocked for the transcription-worker tests. Transcription call counts assert
worker orchestration, not the external provider or shared coordinator.

## Boundaries

See [the production incident investigation](production-database-connection-investigation.md)
for the original evidence and diagnostic limits. These tests are not a
reproduction of the production authentication handshake or proof of production
recovery.

There is no application pool wrapper in this checkout. The idle-error listener
and bounded acquisition timeout exist only in the pool tests; they do not imply
`server/db.ts` has either protection. No production pool settings changed.

The queue worker uses `activeVideos`, not the index's `working` guard. These
tests verify its existing slot accounting after **claim acquisition** failures,
not serialization of every concurrent refill entry point. They do not claim
exactly-once external work after an ambiguous write, process crash, or failed
transcript save. No email/notification behavior or long-video resume behavior
is tested or changed.

Failed index versions remain failed under existing policy. If recording failure
itself cannot acquire a connection, that version may remain `processing`;
continued polling of other pending versions is not recovery of that stranded
version. No automatic requeue policy was introduced.
