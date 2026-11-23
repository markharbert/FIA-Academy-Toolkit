# Read-only Google Postmaster contract check

Mocked tests cannot establish whether Google still accepts our requests. This
separate, manual check uses the same v2 request builder and normalizer as sync.
It is not part of application startup, the scheduler, or the ordinary test suite.

```sh
npm run test:postmaster
npm run test:postmaster:live
# Explicitly opt in and select an existing authorized application's user:
npm run test:postmaster:live -- --live --user-id=EXISTING_APP_USER_ID
```

Run in the application environment that already holds the selected connection.
Never copy credentials into arguments, shell variables, fixtures, or reports.
Without `--live`, no database or Google connection is opened. Without a selected
user or existing authorized connection, the check reports **skipped**, not passed.
No new authorization is requested.

The live check reads domain listings and samples the first returned domain using
the full metrics request over the latest 120 UTC calendar dates (including today).
It follows real pagination tokens for listings, statistics and feedback queries.
It caps work at 40 provider calls and two minutes, with ten-second request timeouts
and transport retries disabled. A budget overrun fails rather than claiming
untested pages passed. OAuth may refresh access in memory using the existing
refresh token. No tokens, traffic history, sync timestamps, or other application
records are written. Do not run the normal sync to perform this check.

Output contains only fixed status/reason identifiers, request count and check
statuses—no domains, feedback IDs, tokens, provider messages or metric values.

- `status: "passed"` means requests, populated schema normalization, and at least
  one actual continuation-page response were checked against Google.
- `status: "skipped"` may mean no opt-in/connection, no domains, no usable metrics,
  or no pagination was observed. Individual fields show what was checked live.
  Empty or privacy-suppressed data cannot prove normalization works.
- `status: "failed"` exits with code 1: investigate query/schema drift, provider
  access, request limits, or setup failure. Never dump raw Google errors.

Requests with no pagination token cannot prove the live pagination contract;
rerun with an authorized account/domain with enough recent traffic when needed.
The check samples one domain, not the account's complete domain history. Skips
exit with code 0 for safe local invocation; automation must inspect `status` and
must not count skipped output as a successful live check.
