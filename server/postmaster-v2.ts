import type { DailyTrafficStat, PostmasterDomainData } from "./postmaster";
import { POSTMASTER_HISTORY_DAYS, postmasterWindow } from "../shared/postmaster-freshness";
export { POSTMASTER_HISTORY_DAYS } from "../shared/postmaster-freshness";

const ROOT = "https://gmailpostmastertools.googleapis.com/v2";
// Live v2 requests reject dates outside the recent history window with a
// generic INVALID_ARGUMENT, even when the requested interval itself is short.
// Older cached dates are retained separately by mergePostmasterHistory.
export const POSTMASTER_V2_SCOPES = [
  "https://www.googleapis.com/auth/postmaster.domain",
  "https://www.googleapis.com/auth/postmaster.traffic.readonly",
  "email",
];

type PostmasterDiagnostic = {
  httpStatus: number;
  googleStatus?: string;
  reasons: string[];
  fields: string[];
  stage?: "domains" | "statistics" | "feedback";
};
export type PostmasterFailure = { code: string; message: string; status: number; needsReconnect: boolean; diagnostic?: PostmasterDiagnostic };
export class PostmasterSyncError extends Error {
  constructor(public failure: PostmasterFailure) { super(failure.message); }
}

/** Never return/log Google's request objects: they contain credentials. */
export function postmasterFailure(error: unknown): PostmasterFailure {
  if (error instanceof PostmasterSyncError) return error.failure;
  const e = error as any;
  const status = Number(e?.response?.status || e?.status || e?.code) || 502;
  const body = e?.response?.data?.error;
  // Deliberately exclude provider messages, request objects, metadata and headers:
  // those can contain credentials or member data. Only schema identifiers escape.
  const identifier = (value: unknown) => typeof value === "string" && /^[A-Z][A-Z_]{0,79}$/.test(value) ? value : undefined;
  const diagnostic: PostmasterDiagnostic = {
    httpStatus: status,
    googleStatus: identifier(body?.status),
    reasons: (Array.isArray(body?.details) ? body.details : [])
      .map((d: any) => identifier(d?.reason)).filter((s: unknown): s is string => !!s),
    fields: (Array.isArray(body?.details) ? body.details : []).flatMap((d: any) =>
      Array.isArray(d?.fieldViolations) ? d.fieldViolations : [])
      .map((v: any) => v?.field)
      .filter((field: unknown): field is string => typeof field === "string"
        && /^(metric_definitions|metricDefinitions|time_query|timeQuery|page_size|pageSize|page_token|pageToken|aggregation_granularity|aggregationGranularity)(\.[a-zA-Z_]+|\[\d+\])*$/.test(field)),
  };
  const text = [e?.message, typeof body === "string" ? body : body?.message].filter(Boolean).join(" ").toLowerCase();
  const reasons = [
    ...(Array.isArray(body?.details) ? body.details.map((d: any) => d.reason) : []),
    ...(Array.isArray(body?.errors) ? body.errors.map((d: any) => d.reason) : []),
  ].filter(Boolean).join(" ").toUpperCase();
  const fail = (code: string, message: string, http = 502, needsReconnect = false): PostmasterFailure => ({ code, message, status: http, needsReconnect, diagnostic });
  if (text.includes("no longer supported") || text.includes("deprecated")) {
    return fail("API_RETIRED", "Google no longer supports this Postmaster API version. The integration needs an update.");
  }
  if (reasons.includes("SERVICE_DISABLED") || text.includes("has not been used in project") || text.includes("api has not been used") || text.includes("api is disabled")) {
    return fail("API_DISABLED", "The Google Postmaster Tools API is disabled for this app. An administrator needs to enable it in Google Cloud.", 503);
  }
  if (text.includes("invalid_grant") || status === 401 || text.includes("token has been expired or revoked")) {
    return fail("AUTH_EXPIRED", "Google authorization expired or was revoked. Reconnect Google to resume syncing; your saved history will be kept.", 401, true);
  }
  if (reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || reasons.includes("INSUFFICIENTPERMISSIONS") || text.includes("insufficient authentication scope") || text.includes("insufficient scope")) {
    return fail("SCOPE_REQUIRED", "Google’s updated Postmaster API needs new permissions. Reconnect Google and approve domain access and email traffic metrics. Your saved history will be kept.", 403, true);
  }
  if (status === 429 || reasons.includes("RATELIMITEXCEEDED") || reasons.includes("QUOTA_EXCEEDED") || reasons.includes("RESOURCE_EXHAUSTED")) {
    return fail("RATE_LIMITED", "Google’s Postmaster request limit was reached. Please wait a few minutes and try again.", 429);
  }
  if (status === 403) return fail("DOMAIN_ACCESS_DENIED", "Google denied Postmaster access. Check that the connected Google account has access to the domain in Postmaster Tools. Your saved history has not been cleared.", 403);
  if (status === 404) return fail("DOMAIN_NOT_FOUND", "Google could not find this Postmaster domain. Verify its registration and access in Google Postmaster Tools.", 404);
  if (status === 400) return fail("QUERY_REJECTED", "Google rejected the Postmaster data request (HTTP 400). Reconnecting will not fix this request error. Your saved history has been kept.", 502);
  if (status >= 500 && status <= 599 && e?.response) return fail("GOOGLE_UNAVAILABLE", `Google Postmaster returned a service error (HTTP ${status}). Your saved history has been kept. Please try again shortly.`, 502);
  return fail("SYNC_UNAVAILABLE", "Could not refresh data from Google Postmaster. Please try again shortly. Your saved history has not been cleared.");
}

export type V2Metric = {
  name: string; baseMetric: { standardMetric: string }; filter?: string;
};
type V2Stat = {
  date?: { year?: number; month?: number; day?: number };
  metric?: string;
  value?: { doubleValue?: number; floatValue?: number; intValue?: string; stringList?: { values?: string[] } };
};
export type PostmasterRequest = <T>(options: {
  url: string; method: "GET" | "POST"; params?: Record<string, string | number>;
  data?: unknown; timeout: number;
}) => Promise<{ data: T }>;
type StatsPage = { domainStats?: V2Stat[]; nextPageToken?: string };
export type PostmasterFetchResult = { domains: PostmasterDomainData[]; warnings: Array<PostmasterFailure & { domainName: string }> };

const metric = (name: string, standardMetric: string, filter?: string): V2Metric => ({
  name, baseMetric: { standardMetric }, ...(filter ? { filter } : {}),
});
const REJECT_REASONS: Record<string, string> = {
  bad_attachment: "BAD_ATTACHMENT",
  bad_or_missing_ptr_record: "BAD_PTR_RECORD",
  ip_in_rbls: "IP_IN_RBLS",
  low_domain_reputation: "LOW_DOMAIN_REPUTATION",
  low_ip_reputation: "LOW_IP_REPUTATION",
  spammy_content: "SPAM_DETECTED",
  stamp_policy_error: "STAMP_POLICY_ERROR",
  other: "OTHER",
};

export const POSTMASTER_METRICS: V2Metric[] = [
  metric("spamRate", "SPAM_RATE"),
  ...["spf", "dkim", "dmarc"].map((auth) => metric(`${auth}SuccessRatio`, "AUTH_SUCCESS_RATE", `auth_type = "${auth}"`)),
  metric("outboundEncryptionRatio", "TLS_ENCRYPTION_RATE", 'traffic_direction = "outbound"'),
  metric("inboundEncryptionRatio", "TLS_ENCRYPTION_RATE", 'traffic_direction = "inbound"'),
  metric("feedbackIds", "FEEDBACK_LOOP_ID"),
  ...Object.keys(REJECT_REASONS).map((reason) => metric(`reject_${reason}`, "DELIVERY_ERROR_RATE", `error_type = "reject" AND error_reason = "${reason}"`)),
  metric("temp_anomalous", "DELIVERY_ERROR_RATE", 'error_type = "temp_fail" AND error_reason = "anomalous_traffic_pattern"'),
  metric("temp_other", "DELIVERY_ERROR_RATE", 'error_type = "temp_fail" AND error_reason = "other"'),
];

function dateKey(date: V2Stat["date"]) {
  if (!date?.year || !date.month || !date.day) return null;
  const key = `${date.year}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;
  const parsed = new Date(`${key}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === key ? key : null;
}

function emptyDay(date: string): DailyTrafficStat {
  return { date, domainReputation: null, spamRate: null, spamRateLow: null, spamRateHigh: null,
    spfSuccessRatio: null, dkimSuccessRatio: null, dmarcSuccessRatio: null,
    outboundEncryptionRatio: null, inboundEncryptionRatio: null,
    ipReputations: [], deliveryErrors: [], feedbackLoops: [] };
}

function numeric(stat: V2Stat) {
  const value = stat.value?.doubleValue ?? stat.value?.floatValue;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

export function normalizePostmasterV2(rows: V2Stat[], feedbackNames: Map<string, string> = new Map()): DailyTrafficStat[] {
  const days = new Map<string, DailyTrafficStat>();
  for (const row of rows) {
    const date = dateKey(row.date);
    if (!date || !row.metric || row.metric === "feedbackIds") continue;
    const n = numeric(row);
    if (n === null) continue; // Suppressed/unavailable statistics are not zero.
    const day = days.get(date) || emptyDay(date);
    const simple = ["spamRate", "spfSuccessRatio", "dkimSuccessRatio", "dmarcSuccessRatio", "outboundEncryptionRatio", "inboundEncryptionRatio"] as const;
    const field = simple.find((name) => name === row.metric);
    if (field) day[field] = n;
    else if (feedbackNames.has(row.metric)) {
      const id = feedbackNames.get(row.metric)!;
      day.feedbackLoops = day.feedbackLoops.filter((f) => f.id !== id);
      day.feedbackLoops.push({ id, spamRatio: n });
    } else if (row.metric.startsWith("reject_") || row.metric.startsWith("temp_")) {
      const permanent = row.metric.startsWith("reject_");
      const errorType = permanent ? REJECT_REASONS[row.metric.slice(7)] : row.metric === "temp_anomalous" ? "ANOMALOUS_TRAFFIC_PATTERN" : "OTHER";
      if (!errorType) continue;
      day.deliveryErrors.push({ errorType, errorClass: permanent ? "PERMANENT_ERROR" : "TEMPORARY_ERROR", errorRatio: n });
    } else continue;
    days.set(date, day);
  }
  return [...days.values()].sort((a, b) => b.date.localeCompare(a.date));
}

export function summarizePostmasterDomain(domainName: string, trafficStats: DailyTrafficStat[]): PostmasterDomainData {
  const sorted = [...trafficStats].sort((a, b) => b.date.localeCompare(a.date));
  return {
    domainName, trafficStats: sorted,
    latestReputation: sorted.find((s) => s.domainReputation && !s.domainReputation.endsWith("UNSPECIFIED"))?.domainReputation ?? null,
    latestSpamRate: sorted.find((s) => s.spamRate !== null)?.spamRate ?? null,
    latestSpfRatio: sorted.find((s) => s.spfSuccessRatio !== null)?.spfSuccessRatio ?? null,
    latestDkimRatio: sorted.find((s) => s.dkimSuccessRatio !== null)?.dkimSuccessRatio ?? null,
    latestDmarcRatio: sorted.find((s) => s.dmarcSuccessRatio !== null)?.dmarcSuccessRatio ?? null,
    latestEncryptionRatio: sorted.find((s) => s.outboundEncryptionRatio !== null)?.outboundEncryptionRatio ?? null,
  };
}

/** Merge by date rather than replacing history with a response's limited window. */
export function mergePostmasterHistory(previous: unknown, incoming: DailyTrafficStat[]) {
  const days = new Map<string, DailyTrafficStat>();
  if (Array.isArray(previous)) {
    for (const day of previous) if (day && typeof day.date === "string") days.set(day.date, day);
  }
  for (const day of incoming) {
    const old = days.get(day.date);
    if (!old) { days.set(day.date, day); continue; }
    const merged = { ...old, ...day };
    for (const key of ["domainReputation", "spamRate", "spamRateLow", "spamRateHigh", "spfSuccessRatio", "dkimSuccessRatio", "dmarcSuccessRatio", "outboundEncryptionRatio", "inboundEncryptionRatio"] as const) {
      if (day[key] == null) (merged as any)[key] = old[key] ?? null;
    }
    // v2 does not expose old domain/IP reputation ratings.
    if (!day.ipReputations.length) merged.ipReputations = old.ipReputations || [];
    days.set(day.date, merged);
  }
  return [...days.values()].sort((a, b) => b.date.localeCompare(a.date));
}

export async function fetchPostmasterV2(request: PostmasterRequest, now = new Date()): Promise<PostmasterFetchResult> {
  const domainNames = new Set<string>();
  const seenDomains = new Set<string>();
  let next: string | undefined;
  do {
    const { data } = await request<{ domains?: Array<{ name?: string }>; nextPageToken?: string }>({
      url: `${ROOT}/domains`, method: "GET", timeout: 30_000,
      params: { pageSize: 200, ...(next ? { pageToken: next } : {}) },
    }).catch((error) => {
      const failure = postmasterFailure(error);
      throw new PostmasterSyncError({ ...failure, diagnostic: { ...failure.diagnostic!, stage: "domains" } });
    });
    for (const domain of data.domains || []) if (domain.name && /^domains\/[^/]+$/.test(domain.name)) domainNames.add(domain.name);
    next = data.nextPageToken || undefined;
    if (next && seenDomains.has(next)) throw new Error("Google repeated its domain pagination token.");
    if (next) seenDomains.add(next);
  } while (next);
  const start = new Date(`${postmasterWindow(POSTMASTER_HISTORY_DAYS, now).startDate}T00:00:00Z`);
  const date = (d: Date) => ({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() });
  const query = async (domain: string, definitions: V2Metric[]) => {
    const rows: V2Stat[] = [];
    const seen = new Set<string>();
    let pageToken: string | undefined;
    do {
      const { data } = await request<StatsPage>({
        url: `${ROOT}/domains/${encodeURIComponent(domain.slice(8))}/domainStats:query`,
        method: "POST", timeout: 30_000,
        data: {
          metricDefinitions: definitions, aggregationGranularity: "DAILY",
          timeQuery: { dateRanges: { dateRanges: [{ start: date(start), end: date(now) }] } },
          pageSize: 200, ...(pageToken ? { pageToken } : {}),
        },
      }).catch((error) => {
        const failure = postmasterFailure(error);
        throw new PostmasterSyncError({ ...failure, diagnostic: { ...failure.diagnostic!, stage: definitions === POSTMASTER_METRICS ? "statistics" : "feedback" } });
      });
      rows.push(...(data.domainStats || []));
      pageToken = data.nextPageToken || undefined;
      if (pageToken && seen.has(pageToken)) throw new Error("Google repeated its statistics pagination token.");
      if (pageToken) seen.add(pageToken);
    } while (pageToken);
    return rows;
  };
  const result: PostmasterFetchResult = { domains: [], warnings: [] };
  for (const domain of domainNames) {
    try {
      const rows = await query(domain, POSTMASTER_METRICS);
      const ids = new Set(rows.filter((r) => r.metric === "feedbackIds").flatMap((r) => r.value?.stringList?.values || []));
      const feedbackNames = new Map<string, string>();
      const allIds = [...ids];
      for (let offset = 0; offset < allIds.length; offset += 30) {
        const definitions = allIds.slice(offset, offset + 30).map((id, index) => {
          const name = `feedback_${offset + index}`;
          feedbackNames.set(name, id);
          return metric(name, "FEEDBACK_LOOP_SPAM_RATE", `feedback_loop_id = ${JSON.stringify(id)}`);
        });
        rows.push(...await query(domain, definitions));
      }
      result.domains.push(summarizePostmasterDomain(domain.slice(8), normalizePostmasterV2(rows, feedbackNames)));
    } catch (error) {
      const failure = postmasterFailure(error);
      if (failure.needsReconnect || ["API_RETIRED", "API_DISABLED", "RATE_LIMITED"].includes(failure.code)) throw new PostmasterSyncError(failure);
      result.warnings.push({ domainName: domain.slice(8), ...failure });
    }
  }
  if (domainNames.size && !result.domains.length) throw new PostmasterSyncError(result.warnings[0]);
  return result;
}
