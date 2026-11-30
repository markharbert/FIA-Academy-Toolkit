# Production background-job database timeouts

Investigated November 30, 2026. All timestamps below are UTC. No application
code, credentials, deployment settings, schema, or live data were changed.

## Conclusion

**Confirmed:** unrelated background jobs intermittently fail with
`Authentication timed out`, SQLSTATE `08P01`. The symptom is a database
authentication/protocol-path failure, not evidence by itself of a bad password
or an exhausted application pool. It persisted across deployments and was still
occurring at **2026-11-30 13:17:15.450**.

**Not established:** whether the underlying failure is in provider connectivity,
database authentication infrastructure, autoscale connection establishment, or
an application-side condition. A provider/proxy-specific attribution is not
supported by the emitted error metadata. No causal link to ClickFunnels imports
was established.

**Precise external blocker:** available production telemetry does not include
the primary database's authentication/connection history, and the read-only SQL
tool connects to a separate read replica. Primary-side diagnostics are required
before selecting a root-cause remedy. There is no verified production fix or
verified recovery after the latest observed error.

## Sources and scope

- Deployment metadata: published, public, **autoscale**, current build successful.
  This is observed deployment state, not an inference from old project notes.
- Read-only production investigation: runtime logs, build timeline, supported
  compute/HTTP metrics and endpoint metrics, collected by the production
  investigation worker. Values below are its reported telemetry observations.
- Parent investigation: local pool/worker implementation and installed `pg-pool`
  source, read-only production SQL, and a network-free pool recovery experiment.
- No customer records or secret values were requested or retained.

## Incident timeline

| Time | Evidence |
| --- | --- |
| Nov 29 04:46:21.490 | Replay transcript index authentication timeout before the initially reported window. |
| Nov 29 05:08 | A build succeeded before the incident window. |
| Nov 29 05:27:02.070 and 05:27:11.669 | Replay transcript queue authentication timeouts. |
| Nov 29 05:33:14 | Health-check connection refused; a lifecycle symptom, not proof of why DB authentication failed. |
| Nov 29 05:36:56.134 | Notification scheduler failed while fetching active email resources. |
| Nov 29 05:40:28.990 | Replay transcript queue authentication timeout. |
| Nov 29 05:48:41.791 | Attachment cleanup failed querying pending attachment uploads. |
| Nov 29 05:49:17.290 and 05:54:25.324 | Replay transcript index authentication timeouts. |
| Nov 29 05:55:42–06:00:16 | A subsequent build started and completed. |
| Nov 29 05:59:52 / 06:00:05 / 06:00:23 | Health-check refusal, process termination, then scheduler restart. |
| Nov 29 06:01:40–06:02:28 | Replay jobs completed after restart; HTTP 200 responses also appeared. This was temporary recovery, not a durable fix. |
| Nov 29 06:05–23:59 | 74 matching authentication-timeout log entries; scheduler failure at 17:02:09.850 and last matching entry at 22:31:10.750. |
| Nov 30 00:00–13:18 | 65 exact authentication-timeout matches and 55 `08P01` matches. These count matching log entries, not distinct failures. |
| Nov 30 11:09:44.406 / 11:09:45.311 | `/api/auth/me` and `/api/workspaces` returned 200 in 101 ms and 157 ms. These are app logs, not SQL traces, and precede the latest failure. |
| Nov 30 13:17:15.450 | Latest confirmed replay queue authentication timeout within the queried window. No verified recovery afterward. |

The initial broad incident error query returned 100 entries and a pagination
cursor; it was not exhaustive. Targeted incident filters returned seven
authentication-timeout matches and six `08P01` matches without truncation.
The later Nov 29 and bounded Nov 30 targeted counts above were not truncated.
Different filters can match different log entries for the same error.

### HTTP and compute correlation

For **[2026-11-29 05:20, 06:05)**:

- `http_request_count`, sum: **605**.
- `http_response_5xx_count`, sum: **2**.
- `http_request_latency`, p95: **363.6 ms**.
- Availability metric, average: **100%**. This is the platform's availability
  measure, not proof every request or background job succeeded.
- Both HTTP 5xx responses were attributed to `/api/admin/cf/import/execute`
  (three requests total to that endpoint). This identifies request impact,
  not the origin of failures across other subsystems.
- CPU peaked around **86.8%**, memory around **9.1%**, without sustained
  resource saturation in the reported series.
- Minute-level instance samples varied between zero and two despite traffic;
  these aggregates cannot reliably reconstruct individual instance lifecycles.

Baseline **[04:30, 05:20)**: 228 HTTP requests, no observed HTTP 5xx, 100%
reported availability. Background authentication errors nevertheless appeared
before the main incident window.

## Connection lifecycle findings

- `server/db.ts` creates one main `pg.Pool` per process using `DATABASE_URL`,
  shared by Drizzle and direct SQL callers.
- Installed defaults: maximum 10 connections, minimum zero, idle eviction after
  10 seconds, no configured connection-acquisition timeout, no lifetime limit.
  Ten is per process, not the whole autoscale deployment.
- No main-pool `error` listener or pool-count diagnostics are installed.
  `server/index.ts` catches process-level uncaught errors, but those handlers
  are not a substitute for pool-specific failure handling.
- `server/projects-mcp/recovery.ts` has a separate four-connection lock pool
  with a 1.5-second acquisition timeout, one-second idle timeout and an error
  listener. Therefore ten is not the application's total possible connection
  count, even in one process.
- Replay queue/index polling uses `pool.query`. Installed `pg-pool` removes a
  failed connection attempt from its client list and services subsequent work;
  query errors release clients with the error. It does not retain a permanently
  occupied slot solely because authentication failed.
- Inspected explicit checkout paths (transcript indexing and course/Bunny
  advisory locks) release in `finally`. This is not a proof that every path
  throughout the application is leak-free.
- Replay queue/index retry via their existing poll intervals; index polling is
  every two seconds. Notification scheduling starts after one minute and runs
  hourly. Attachment cleanup runs every 15 minutes. Their errors are caught and
  logged, but no shared pool/backoff diagnostics identify connection pressure.
- In-process intervals only run while their process is executing. Autoscale
  scheduling continuity is a separate reliability concern; it is not proven to
  cause this particular authentication error.

### Verified bounded local experiment

A network-free Node experiment used the **installed** `pg.Pool` with an injected
fake client. The first connection returned `Authentication timed out` / `08P01`;
the next succeeded. Assertions passed that:

1. The first error propagates without occupying a remaining pool slot
   (`totalCount=0`, `waitingCount=0`).
2. The next query creates a fresh client, succeeds, and returns it to idle.
3. The pool defaults match those listed above.

This rules out “this authentication error necessarily poisons the pool forever”
as a library behavior. It does **not** reproduce the live authentication
handshake or prove production has no contention. An initial experiment wrongly
expected the pool to call `end()` on a failed handshake; installed source shows
it removes that client instead. The corrected experiment checks slot removal
and subsequent query recovery, not an unsupported cleanup assumption.

## Read-only SQL findings and limits

At Nov 30 **13:17:01.932**, the production SQL tool reported:

- `pg_is_in_recovery() = true`.
- `pg_postmaster_start_time() = 13:17:01.375`.
- `max_connections = 450`, `authentication_timeout = 1min`,
  `idle_in_transaction_session_timeout = 5min`.

At **13:17:23.320**, `pg_stat_activity` showed only one active connection (the
diagnostic query). At **13:17:26.870**, replica-local statistics reported one
backend, four sessions, no abandoned/fatal/killed sessions or deadlocks.

**These are observations of a newly started read replica.** They cannot show
primary load, primary connection limits in effect during the incident, primary
restarts, or the deployment-to-primary authentication path. In particular,
“one connection out of 450” is not evidence against primary saturation.

## Hypothesis assessment

| Hypothesis | Evidence and decision |
| --- | --- |
| Provider connection/authentication failure | Consistent with identical authentication-path errors across unrelated jobs. Exact provider component and trigger are unproven without primary-side diagnostics. |
| Incorrect/rotated credentials | No evidence of a persistent invalid-password error; successful operations interleave with failures. Do not rotate credentials on this evidence. |
| Autoscale lifecycle | Current deployment is autoscale, and lifecycle symptoms exist. Errors precede and follow a restart, so a single startup/revision is insufficient to explain them. Lack of per-instance correlation prevents excluding lifecycle involvement. |
| Pool exhaustion/leak | No incident pool counters, waiting times or primary connection history. Library recovery experiment argues against permanent slot leakage from the auth failure itself, not against every contention scenario. Do not increase pool size speculatively. |
| One bad deployment | Errors occur before and after the subsequent build/restart. Not supported as the sole explanation. |
| ClickFunnels imports | Two import HTTP errors overlap the window, but unrelated jobs fail independently. No established causal link. |

The Nov 30 raw error has `code: '08P01'`, `routine: undefined`,
`line: undefined`, and no emitted `file` field; a Nov 29 error explicitly has
`file: undefined`. These logs do not identify a backend routine or establish
that a proxy generated the response.

## Operator request needed to unblock root cause

Ask the operator of the **primary production database and its connection path**
for connection/authentication diagnostics and correlate:

- **Nov 29 05:20–06:05**, especially 05:36:56.134, 05:48:41.791,
  and 05:54:25.324.
- **Nov 29 06:05–Nov 30 00:00**, especially 17:02:09.850 and 22:31:10.750.
- **Nov 30 00:00–13:18**, especially **13:17:15.450**.

Request primary-side active/connecting connection history and limits,
authentication latency/failures, restarts/wake events, network/TLS faults,
backend file/routine where available, any intermediary's upstream connection
errors, and deployment instance/revision correlation. Establish the actual
connection topology rather than presuming an auth proxy exists. No passwords,
connection strings or raw customer payloads are needed in the response.

If application telemetry cannot access these records, the next action is to
request them through the database/platform operator's support channel. The
available tooling cannot resolve this evidence gap by querying the read replica
again.

## Remedy decision and verification criteria

**No root-cause fix is justified yet.** Do not change deployment targets,
credentials, primary data/schema, or pool size based on this investigation.

Potential bounded application hardening, for a separately approved change:
redacted pool error telemetry with process identity, total/idle/waiting counts
and acquisition duration, a bounded acquisition timeout, and pool-specific idle
error handling. These improve diagnosis/failure containment; they are not
presented as a cure for provider authentication failures. Never blindly retry
email sends, writes, or whole transactions whose result may already have
committed.

Verify any chosen change with injected authentication and idle-connection
failures, pool-slot recovery, bounded waiting, and continued worker polling.
After an approved release, compare exact auth-error counts, acquisition
latencies, pool pressure and durable job completions across an equally long
window, including a real idle-to-active transition. A healthy landing page or
one successful SQL query is insufficient proof of recovery.
