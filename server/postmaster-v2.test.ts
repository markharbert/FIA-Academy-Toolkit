import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchPostmasterV2, normalizePostmasterV2, mergePostmasterHistory, summarizePostmasterDomain, postmasterFailure, POSTMASTER_METRICS, POSTMASTER_V2_SCOPES } from "./postmaster-v2";
import { syncPostmasterConnection } from "./postmaster-sync";
import type { PostmasterRequest } from "./postmaster-v2";
import { checkPostmasterV2Contract } from "./postmaster-contract";
import { checkPostmasterConnectionContract } from "./postmaster";

const day = { year: 2026, month: 11, day: 22 };
const metricRow = (metric: string, value: unknown, date = day) => ({ date, metric, value } as any);
const error403 = (reason?: string) => ({
  response: { status: 403, data: { error: { message: "Permission denied", details: reason ? [{ reason }] : [] } } },
  config: { headers: { authorization: "never-log-this" } },
});
const stats = (value = .01) => normalizePostmasterV2([metricRow("spamRate", { doubleValue: value })]);

test("diagnostics identify Google request rejection without exposing raw provider data", () => {
  const failure = postmasterFailure({
    response: { status: 400, data: { error: {
      status: "INVALID_ARGUMENT", message: "secret-message",
      details: [{ reason: "INVALID_ARGUMENT", metadata: { token: "secret-token" },
        fieldViolations: [{ field: "metricDefinitions[2].filter", description: "secret-description" }, { field: "secret-field" }] }],
    } } },
    config: { headers: { authorization: "secret-authorization" } },
  });
  assert.equal(failure.code, "QUERY_REJECTED");
  assert.equal(failure.needsReconnect, false);
  assert.equal(failure.diagnostic?.httpStatus, 400);
  assert.equal(failure.diagnostic?.googleStatus, "INVALID_ARGUMENT");
  assert.deepEqual(failure.diagnostic?.fields, ["metricDefinitions[2].filter"]);
  assert.ok(!JSON.stringify(failure).includes("secret-"));
});

test("failure diagnostics preserve the failing API stage", async () => {
  await assert.rejects(fetchPostmasterV2(async () => {
    throw { response: { status: 500, data: { error: { status: "INTERNAL" } } } };
  }), (error: any) => error.failure.code === "GOOGLE_UNAVAILABLE"
    && error.failure.diagnostic.stage === "domains" && error.failure.diagnostic.httpStatus === 500);
});

test("v2 scopes request domain listing and read-only traffic metrics, not retired scope", () => {
  assert.ok(POSTMASTER_V2_SCOPES.includes("https://www.googleapis.com/auth/postmaster.domain"));
  assert.ok(POSTMASTER_V2_SCOPES.includes("https://www.googleapis.com/auth/postmaster.traffic.readonly"));
  assert.ok(!POSTMASTER_V2_SCOPES.includes("https://www.googleapis.com/auth/postmaster.readonly"));
  assert.ok(!POSTMASTER_METRICS.some((m) => /REPUTATION/.test(m.baseMetric.standardMetric)));
});

test("metric-per-day records combine correctly; numeric zeros are valid and omitted metrics stay null", () => {
  const normalized = normalizePostmasterV2([
    metricRow("spamRate", { doubleValue: 0 }),
    metricRow("spfSuccessRatio", { floatValue: .95 }),
    metricRow("dkimSuccessRatio", { doubleValue: .99 }),
    metricRow("dmarcSuccessRatio", {}),
    metricRow("inboundEncryptionRatio", { doubleValue: 1 }),
    metricRow("outboundEncryptionRatio", { doubleValue: .98 }),
  ]);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].spamRate, 0);
  assert.equal(normalized[0].spfSuccessRatio, .95);
  assert.equal(normalized[0].dmarcSuccessRatio, null);
  assert.equal(normalized[0].domainReputation, null);
  assert.deepEqual(normalized[0].ipReputations, []);
  assert.equal(normalized[0].date, "2026-11-22");
});

test("invalid dates, unavailable values and out-of-range ratios never become fake zeros", () => {
  assert.deepEqual(normalizePostmasterV2([
    metricRow("spamRate", { doubleValue: NaN }),
    metricRow("spamRate", { doubleValue: 50 }),
    metricRow("spamRate", { intValue: "1" }),
    metricRow("spamRate", { doubleValue: .2 }, { year: 2026, month: 2, day: 30 }),
  ]), []);
});

test("feedback-loop metrics and delivery error classes preserve correct values", () => {
  const [s] = normalizePostmasterV2([
    metricRow("feedback_0", { doubleValue: .02 }),
    metricRow("reject_low_domain_reputation", { doubleValue: .1 }),
    metricRow("temp_anomalous", { doubleValue: .03 }),
    metricRow("reject_ip_in_rbls", { doubleValue: .04 }),
  ], new Map([["feedback_0", "campaign-A"]]));
  assert.deepEqual(s.feedbackLoops, [{ id: "campaign-A", spamRatio: .02 }]);
  assert.deepEqual(s.deliveryErrors.map((e) => e.errorClass), ["PERMANENT_ERROR", "TEMPORARY_ERROR", "PERMANENT_ERROR"]);
  assert.equal(s.deliveryErrors[2].errorType, "IP_IN_RBLS");
});

test("v2 fetch handles domain and per-metric pagination, date range, and feedback discovery", async () => {
  const requests: any[] = [];
  const request: PostmasterRequest = async (opts) => {
    requests.push(opts);
    let data: unknown;
    if (opts.method === "GET") {
      data = opts.params?.pageToken
        ? { domains: [{ name: "domains/second.test" }] }
        : { domains: [{ name: "domains/first.test" }], nextPageToken: "domains-next" };
    } else {
      const body = opts.data as any;
      if (body.metricDefinitions[0].baseMetric.standardMetric === "FEEDBACK_LOOP_SPAM_RATE") {
        data = { domainStats: [metricRow("feedback_0", { doubleValue: .025 })] };
        assert.equal(body.metricDefinitions[0].filter, 'feedback_loop_id = "campaign-A"');
      } else if (body.pageToken) {
        data = { domainStats: [metricRow("spfSuccessRatio", { floatValue: 1 })] };
      } else {
        data = { domainStats: [metricRow("spamRate", { doubleValue: .001 }), metricRow("feedbackIds", { stringList: { values: ["campaign-A"] } })], nextPageToken: "metrics-next" };
      }
    }
    return { data: data as any };
  };
  const result = await fetchPostmasterV2(request, new Date("2026-11-23T12:00:00Z"));
  assert.equal(result.domains.length, 2);
  assert.equal(result.domains[0].latestSpfRatio, 1);
  assert.equal(result.domains[0].trafficStats[0].feedbackLoops[0].spamRatio, .025);
  assert.deepEqual(result.warnings, []);
  assert.ok(requests.every((r) => r.url.startsWith("https://gmailpostmastertools.googleapis.com/v2/")));
  const body = requests.find((r) => r.method === "POST").data;
  assert.equal(body.aggregationGranularity, "DAILY");
  assert.equal(body.pageSize, 200);
  assert.deepEqual(body.timeQuery.dateRanges.dateRanges[0].end, { year: 2026, month: 11, day: 23 });
  assert.deepEqual(body.timeQuery.dateRanges.dateRanges[0].start, { year: 2026, month: 7, day: 27 });
  assert.ok(!JSON.stringify(body).includes("trafficStats"));
});

test("sync stays inside Google's accepted history window for every statistics and feedback page", async () => {
  let queries = 0;
  const result = await fetchPostmasterV2(async (opts) => {
    if (opts.method === "GET") return { data: { domains: [{ name: "domains/example.test" }] } as any };
    const body = opts.data as any;
    const range = body.timeQuery.dateRanges.dateRanges[0];
    const start = Date.UTC(range.start.year, range.start.month - 1, range.start.day);
    const end = Date.UTC(range.end.year, range.end.month - 1, range.end.day);
    // Reproduces Google's live rejection of the former 180-day request.
    if (start < Date.UTC(2026, 6, 27) || end - start > 119 * 86_400_000) {
      throw { response: { status: 400, data: { error: { status: "INVALID_ARGUMENT" } } } };
    }
    queries++;
    if (body.metricDefinitions[0].baseMetric.standardMetric === "FEEDBACK_LOOP_SPAM_RATE") {
      return { data: { domainStats: [metricRow("feedback_0", { doubleValue: .02 })] } as any };
    }
    if (body.pageToken) return { data: { domainStats: [metricRow("spamRate", { doubleValue: .01 })] } as any };
    return { data: {
      domainStats: [metricRow("feedbackIds", { stringList: { values: ["campaign-A"] } })],
      nextPageToken: "next",
    } as any };
  }, new Date("2026-11-23T02:00:00Z"));
  assert.equal(queries, 3);
  assert.equal(result.domains[0].latestSpamRate, .01);
  assert.equal(result.domains[0].trafficStats[0].feedbackLoops[0].spamRatio, .02);
  assert.deepEqual(result.warnings, []);
});

test("all pages of metrics are read, not a fixed six-page truncation", async () => {
  let pages = 0;
  const result = await fetchPostmasterV2(async (opts) => {
    if (opts.method === "GET") return { data: { domains: [{ name: "domains/example.test" }] } as any };
    pages++;
    return { data: { domainStats: [metricRow("spamRate", { doubleValue: .01 }, { year: 2026, month: 11, day: pages })], ...(pages < 8 ? { nextPageToken: `page-${pages + 1}` } : {}) } as any };
  });
  assert.equal(pages, 8);
  assert.equal(result.domains[0].trafficStats.length, 8);
});

test("repeated pagination tokens fail instead of silently truncating cached data", async () => {
  await assert.rejects(fetchPostmasterV2(async () => ({ data: { domains: [], nextPageToken: "same" } as any })), /pagination token/);
});

test("per-domain access errors leave that domain out of update results, rather than blanking it", async () => {
  const result = await fetchPostmasterV2(async (opts) => {
    if (opts.method === "GET") return { data: { domains: [{ name: "domains/good.test" }, { name: "domains/denied.test" }] } as any };
    if (opts.url.includes("denied.test")) throw error403();
    return { data: { domainStats: [metricRow("spamRate", { doubleValue: .01 })] } as any };
  });
  assert.deepEqual(result.domains.map((d) => d.domainName), ["good.test"]);
  assert.equal(result.warnings[0].code, "DOMAIN_ACCESS_DENIED");
  assert.equal(result.warnings[0].needsReconnect, false);
});

test("all-domain failures and global missing-consent errors fail the refresh", async () => {
  for (const error of [error403(), error403("ACCESS_TOKEN_SCOPE_INSUFFICIENT")]) {
    await assert.rejects(fetchPostmasterV2(async (opts) => {
      if (opts.method === "GET") return { data: { domains: [{ name: "domains/example.test" }] } as any };
      throw error;
    }), (e: any) => e.failure.status === 403);
  }
});

test("errors distinguish consent, revoked login, disabled API, retired API, quota and domain access", () => {
  const cases: Array<[unknown, string, boolean]> = [
    [error403("ACCESS_TOKEN_SCOPE_INSUFFICIENT"), "SCOPE_REQUIRED", true],
    [error403("SERVICE_DISABLED"), "API_DISABLED", false],
    [error403(), "DOMAIN_ACCESS_DENIED", false],
    [{ response: { status: 401, data: { error: "invalid_grant" } } }, "AUTH_EXPIRED", true],
    [{ response: { status: 429 } }, "RATE_LIMITED", false],
    [{ message: "This version of the Postmaster Tools API is no longer supported." }, "API_RETIRED", false],
    [{ response: { status: 404 } }, "DOMAIN_NOT_FOUND", false],
    [new Error("private provider data"), "SYNC_UNAVAILABLE", false],
  ];
  for (const [error, code, needsReconnect] of cases) {
    const result = postmasterFailure(error);
    assert.equal(result.code, code);
    assert.equal(result.needsReconnect, needsReconnect);
    assert.ok(!JSON.stringify(result).includes("never-log-this"));
    assert.ok(!JSON.stringify(result).includes("private provider data"));
  }
});

test("history merge preserves old days and legacy ratings while refreshing supported metrics", () => {
  const old = { ...stats()[0], date: "2026-08-18", domainReputation: "HIGH", ipReputations: [{ reputation: "HIGH", numIps: 1, ipCount: 1, sampleIps: [] }] };
  const updatedSameDay = { ...stats(.02)[0], date: old.date };
  const result = mergePostmasterHistory([old], [updatedSameDay, ...stats(0)]);
  assert.equal(result.length, 2);
  assert.equal(result[1].domainReputation, "HIGH");
  assert.equal(result[1].ipReputations.length, 1);
  assert.equal(result[1].spamRate, .02);
  assert.equal(summarizePostmasterDomain("example.test", result).latestSpamRate, 0);
  assert.deepEqual(mergePostmasterHistory([old], []), [old]);
});

function fakeStorage() {
  const writes: any[] = [];
  let synced = 0;
  const previous = { ...stats(.01)[0], date: "2026-08-18", domainReputation: "HIGH" };
  return {
    writes, get synced() { return synced; },
    getPostmasterConnection: async () => ({ oauthAccessToken: "test-access", oauthRefreshToken: "test-refresh", oauthTokenExpiry: null, connectedEmail: "member@example.test" }),
    upsertPostmasterConnection: async (_id: string, data: any) => { writes.push({ type: "tokens", data }); return data; },
    getPostmasterDomains: async () => [{ domainName: "example.test", latestReputation: "HIGH", trafficStats: [previous] }],
    upsertPostmasterDomain: async (_id: string, name: string, data: any) => { writes.push({ type: "domain", name, data }); },
    updatePostmasterLastSynced: async () => { synced++; },
  };
}

test("failed provider requests make no domain writes and do not mark a successful sync", async () => {
  const storage = fakeStorage();
  await assert.rejects(syncPostmasterConnection("user1", storage as any, async () => { throw error403(); }));
  assert.equal(storage.writes.length, 0);
  assert.equal(storage.synced, 0);
});

test("successful sync preserves existing history and records token rotation without clearing refresh token", async () => {
  const storage = fakeStorage();
  const result = await syncPostmasterConnection("user1", storage as any, async (_access, _refresh, options) => {
    await options?.onTokens?.({ accessToken: "new-test-access", expiry: new Date("2026-11-24T00:00:00Z") });
    return { domains: [summarizePostmasterDomain("example.test", stats(0))], warnings: [] };
  });
  assert.equal(result.success, true);
  assert.equal(storage.synced, 1);
  assert.equal(storage.writes[0].data.oauthRefreshToken, "test-refresh");
  assert.equal(storage.writes[1].data.trafficStats.length, 2);
  assert.equal(storage.writes[1].data.latestReputation, "HIGH");
  assert.equal(storage.writes[1].data.latestSpamRate, 0);
});

test("partial sync updates only successful domains and does not claim all domains were refreshed", async () => {
  const storage = fakeStorage();
  const result = await syncPostmasterConnection("user1", storage as any, async () => ({
    domains: [summarizePostmasterDomain("example.test", stats())],
    warnings: [{ domainName: "denied.test", ...postmasterFailure(error403()) }],
  }));
  assert.equal(result.partial, true);
  assert.equal(storage.writes.length, 1);
  assert.equal(storage.writes[0].name, "example.test");
  assert.equal(storage.synced, 0);
});

const contractNow = new Date("2026-11-23T12:00:00Z");
const contractPage = (domainStats: unknown[] = [], nextPageToken?: string) => ({
  data: { domainStats, ...(nextPageToken ? { nextPageToken } : {}) } as any,
});
const oneDomain = () => ({ data: { domains: [{ name: "domains/private.example" }] } as any });

test("live contract requires explicit opt-in and selection before reading credentials or making requests", async () => {
  let reads = 0;
  let factories = 0;
  const storage = { getPostmasterConnection: async () => { reads++; return undefined; } };
  const factory = (): PostmasterRequest => { factories++; throw new Error("must not create client"); };
  for (const live of [false, undefined, "true", 1]) {
    const result = await checkPostmasterConnectionContract({ live: live as any, userId: "selected" }, storage, factory);
    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "OPT_IN_REQUIRED");
    assert.equal(result.requests, 0);
  }
  assert.equal((await checkPostmasterConnectionContract({ live: true }, storage, factory)).reason, "CONNECTION_SELECTION_REQUIRED");
  assert.equal(reads, 0);
  assert.equal(factories, 0);
  assert.equal((await checkPostmasterConnectionContract({ live: true, userId: "selected" }, storage, factory)).reason, "NO_AUTHORIZED_CONNECTION");
  assert.equal(reads, 1);
  assert.equal(factories, 0);
});

test("opted-in check uses existing credentials without storage writes or sync timestamp changes", async () => {
  const storage = fakeStorage();
  let created = 0;
  const result = await checkPostmasterConnectionContract({ live: true, userId: "user1" }, storage as any, (connection) => {
    created++;
    assert.equal(connection.oauthAccessToken, "test-access");
    return async () => ({ data: { domains: [] } as any });
  });
  assert.equal(created, 1);
  assert.equal(result.reason, "NO_DOMAINS");
  assert.equal(result.status, "skipped");
  assert.deepEqual(storage.writes, []);
  assert.equal(storage.synced, 0);
});

test("live contract exercises full recent queries, normalization and real continuation tokens, sampling one domain", async () => {
  const calls: any[] = [];
  const report = await checkPostmasterV2Contract(async (opts) => {
    calls.push(opts);
    assert.ok(opts.timeout > 0 && opts.timeout <= 10_000);
    if (opts.method === "GET") return { data: {
      domains: [{ name: opts.params?.pageToken ? "domains/another.private" : "domains/private.example" }],
      ...(!opts.params?.pageToken ? { nextPageToken: "private-domain-token" } : {}),
    } as any };
    assert.ok(opts.url.includes("private.example"));
    const body = opts.data as any;
    assert.deepEqual(body.timeQuery.dateRanges.dateRanges[0], {
      start: { year: 2026, month: 7, day: 27 }, end: { year: 2026, month: 11, day: 23 },
    });
    if (body.metricDefinitions[0].name.startsWith("feedback_")) {
      return body.pageToken ? contractPage([metricRow("feedback_0", { doubleValue: .02 })])
        : contractPage([], "private-feedback-token");
    }
    assert.deepEqual(body.metricDefinitions, POSTMASTER_METRICS);
    return body.pageToken ? contractPage([metricRow("spamRate", { doubleValue: 0 })])
      : contractPage([metricRow("feedbackIds", { stringList: { values: ["private-campaign"] } })], "private-stats-token");
  }, contractNow);
  assert.deepEqual(report, {
    status: "passed", reason: "LIVE_CONTRACT_VERIFIED", requests: 6,
    requestContract: "passed", schemaNormalization: "passed", pagination: "passed",
  });
  assert.equal(calls[3].data.pageToken, "private-stats-token");
  assert.equal(calls[5].data.pageToken, "private-feedback-token");
  assert.ok(!JSON.stringify(report).includes("private"));
});

test("empty, privacy-suppressed and unpaginated live responses explicitly skip unexercised checks", async () => {
  for (const rows of [[], [metricRow("spamRate", {})], [metricRow("spamRate", { doubleValue: .01 })]]) {
    const report = await checkPostmasterV2Contract(async (opts) => opts.method === "GET" ? oneDomain() : contractPage(rows), contractNow);
    assert.equal(report.status, "skipped");
    assert.equal(report.requestContract, "passed");
    assert.equal(report.pagination, "skipped");
    assert.equal(report.schemaNormalization, rows[0]?.value?.doubleValue ? "passed" : "skipped");
    assert.equal(report.reason, report.schemaNormalization === "passed" ? "PAGINATION_NOT_OBSERVED" : "NO_USABLE_METRICS");
  }
});

test("live schema drift fails instead of silently normalizing to empty or zero", async () => {
  const cases = [
    { domainStats: "private-malformed" },
    { domainStats: [metricRow("unexpectedMetric", { doubleValue: .1 })] },
    { domainStats: [metricRow("spamRate", { intValue: "1" })] },
    { domainStats: [metricRow("spamRate", { doubleValue: 2 })] },
    { domainStats: [metricRow("spamRate", { doubleValue: .1 }, { year: 2026, month: 2, day: 30 })] },
    { domainStats: [metricRow("spamRate", { doubleValue: .1 }, { year: 2026, month: 7, day: 26 })] },
    { domainStats: [metricRow("feedbackIds", { stringList: { values: [123] } })] },
    { domainStats: [], nextPageToken: 123 },
    null,
  ];
  for (const data of cases) {
    const result = await checkPostmasterV2Contract(async (opts) => opts.method === "GET" ? oneDomain() : { data: data as any }, contractNow);
    assert.equal(result.status, "failed");
    assert.match(result.reason, /CHANGED$/);
    assert.ok(!JSON.stringify(result).includes("private"));
  }
  const domains = await checkPostmasterV2Contract(async () => ({ data: { domains: [{ name: "invalid/private-domain" }] } as any }), contractNow);
  assert.equal(domains.reason, "DOMAIN_SCHEMA_CHANGED");
});

test("contract reports provider rejection and authorization failures safely, never as live success", async () => {
  for (const [status, reason] of [[400, "QUERY_REJECTED"], [401, "AUTH_EXPIRED"], [429, "RATE_LIMITED"]] as const) {
    const result = await checkPostmasterV2Contract(async () => {
      throw { response: { status, data: { error: { message: "private-metrics" } } },
        config: { headers: { Authorization: "private-token" } } };
    }, contractNow);
    assert.equal(result.status, "failed");
    assert.equal(result.reason, reason);
    assert.ok(!JSON.stringify(result).includes("private"));
  }
});

test("contract bounds even unique endless pagination and does not claim unchecked pages passed", async () => {
  let calls = 0;
  const result = await checkPostmasterV2Contract(async () => {
    calls++;
    return { data: { domains: [], nextPageToken: `private-page-${calls}` } as any };
  }, contractNow);
  assert.equal(calls, 40);
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "REQUEST_BUDGET_EXCEEDED");
});

test("contract fails repeated statistics tokens rather than accepting a truncated successful check", async () => {
  const report = await checkPostmasterV2Contract(async (opts) => opts.method === "GET" ? oneDomain()
    : contractPage([metricRow("spamRate", { doubleValue: .01 })], "private-repeated-token"), contractNow);
  assert.equal(report.status, "failed");
  assert.ok(!JSON.stringify(report).includes("private"));
});
