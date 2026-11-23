import { fetchPostmasterV2, normalizePostmasterV2, POSTMASTER_HISTORY_DAYS, postmasterFailure } from "./postmaster-v2";
import type { PostmasterRequest } from "./postmaster-v2";

type Check = "passed" | "skipped";
export type PostmasterContractReport = {
  status: Check | "failed";
  reason: string;
  requests: number;
  requestContract: Check;
  schemaNormalization: Check;
  pagination: Check;
};

export function skippedPostmasterContract(reason: string): PostmasterContractReport {
  return { status: "skipped", reason, requests: 0, requestContract: "skipped", schemaNormalization: "skipped", pagination: "skipped" };
}

class ContractError extends Error {}
const object = (v: any) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Runs the actual sync request/normalization path, but samples only the first
 * domain. Never returns provider objects, domain names, feedback IDs or metrics.
 * No storage dependency: this cannot update history, tokens or sync timestamps.
 */
export async function checkPostmasterV2Contract(request: PostmasterRequest, now = new Date()): Promise<PostmasterContractReport> {
  const report = skippedPostmasterContract("NO_DOMAINS");
  const deadline = Date.now() + 120_000;
  let selectedDomain = false;
  let contractFailure: string | undefined;
  // The sync fetcher deliberately converts per-domain failures to warnings.
  // Keep our fixed diagnostic locally so it survives that conversion without
  // changing normal production sync's error handling.
  const fail = (code: string): never => {
    contractFailure = code;
    throw new ContractError(code);
  };
  const start = new Date(now);
  start.setUTCDate(start.getUTCDate() - (POSTMASTER_HISTORY_DAYS - 1));
  const date = (d: Date) => ({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() });
  try {
    const guarded: PostmasterRequest = async <T>(options: Parameters<PostmasterRequest>[0]) => {
      if (report.requests >= 40 || Date.now() >= deadline) fail("REQUEST_BUDGET_EXCEEDED");
      const listing = options.method === "GET" && options.url === "https://gmailpostmastertools.googleapis.com/v2/domains";
      const body = options.data as any;
      if (!listing) {
        if (options.method !== "POST" || !/^https:\/\/gmailpostmastertools\.googleapis\.com\/v2\/domains\/[^/]+\/domainStats:query$/.test(options.url)) fail("UNEXPECTED_REQUEST");
        const range = body?.timeQuery?.dateRanges?.dateRanges;
        if (range?.length !== 1 || JSON.stringify(range[0]) !== JSON.stringify({ start: date(start), end: date(now) })
          || body.aggregationGranularity !== "DAILY" || body.pageSize !== 200) fail("QUERY_CONTRACT_CHANGED");
      }
      report.requests++;
      const { data } = await request<any>({ ...options, timeout: Math.min(10_000, deadline - Date.now()) });
      if (!object(data) || (data.nextPageToken !== undefined && typeof data.nextPageToken !== "string")) fail("RESPONSE_SCHEMA_CHANGED");
      if (listing) {
        if (data.domains !== undefined && !Array.isArray(data.domains)) fail("DOMAIN_SCHEMA_CHANGED");
        const domains = data.domains || [];
        for (const domain of domains) {
          if (!object(domain) || typeof domain.name !== "string" || !/^domains\/[^/]+$/.test(domain.name)) fail("DOMAIN_SCHEMA_CHANGED");
        }
        if (options.params?.pageToken) report.pagination = "passed";
        // Preserve list pagination while bounding expensive metric queries to
        // one domain. Remaining domains and their metrics are never returned.
        const sample = selectedDomain ? [] : domains.slice(0, 1);
        if (sample.length) selectedDomain = true;
        return { data: { ...data, domains: sample } as T };
      }
      if (data.domainStats !== undefined && !Array.isArray(data.domainStats)) fail("STATISTICS_SCHEMA_CHANGED");
      const definitions = new Map<string, any>(body.metricDefinitions.map((d: any) => [d.name, d]));
      for (const row of data.domainStats || []) {
        if (!object(row) || !definitions.has(row.metric) || !object(row.date)
          || !["year", "month", "day"].every((key) => Number.isInteger(row.date[key]))) fail("STATISTICS_SCHEMA_CHANGED");
        const key = `${row.date.year}-${String(row.date.month).padStart(2, "0")}-${String(row.date.day).padStart(2, "0")}`;
        const parsed = new Date(`${key}T00:00:00Z`);
        if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== key
          || key < start.toISOString().slice(0, 10) || key > now.toISOString().slice(0, 10)) fail("STATISTICS_DATE_CHANGED");
        if (row.value === undefined) continue; // Privacy-suppressed, not zero.
        if (!object(row.value)) fail("METRIC_VALUE_CHANGED");
        if (row.metric === "feedbackIds") {
          if (!object(row.value.stringList) || (row.value.stringList.values !== undefined
            && (!Array.isArray(row.value.stringList.values) || row.value.stringList.values.some((id: unknown) => typeof id !== "string")))) fail("FEEDBACK_SCHEMA_CHANGED");
          continue;
        }
        if (!Object.keys(row.value).length) continue; // Unavailable metric.
        const value = row.value.doubleValue ?? row.value.floatValue;
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) fail("METRIC_VALUE_CHANGED");
        const feedback = row.metric.startsWith("feedback_") ? new Map([[row.metric, "contract-feedback"]]) : undefined;
        if (normalizePostmasterV2([row], feedback).length !== 1) fail("NORMALIZATION_CHANGED");
        report.schemaNormalization = "passed";
      }
      if (body.pageToken) report.pagination = "passed";
      return { data: data as T };
    };
    const result = await fetchPostmasterV2(guarded, now);
    if (contractFailure) fail(contractFailure);
    if (result.warnings.length) fail("PROVIDER_QUERY_FAILED");
    if (result.domains.length) {
      report.requestContract = "passed";
      report.reason = report.schemaNormalization === "skipped" ? "NO_USABLE_METRICS"
        : report.pagination === "skipped" ? "PAGINATION_NOT_OBSERVED" : "LIVE_CONTRACT_VERIFIED";
      report.status = report.schemaNormalization === "passed" && report.pagination === "passed" ? "passed" : "skipped";
    }
    return report;
  } catch (error) {
    // Never return raw errors, including Gaxios config/headers and provider text.
    const reason = contractFailure ?? (error instanceof ContractError ? error.message : postmasterFailure(error).code);
    return { ...report, status: "failed", reason };
  }
}
