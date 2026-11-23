// UTC calendar dates, including today, match Google's live query bounds.
export const POSTMASTER_HISTORY_DAYS = 120;

export function postmasterWindow(days = POSTMASTER_HISTORY_DAYS, now = new Date()) {
  const start = new Date(now);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return { startDate: start.toISOString().slice(0, 10), endDate: now.toISOString().slice(0, 10) };
}

type MetricDay = {
  date: string;
  spamRate?: number | null;
  spamRateLow?: number | null;
  spamRateHigh?: number | null;
  spfSuccessRatio?: number | null;
  dkimSuccessRatio?: number | null;
  dmarcSuccessRatio?: number | null;
  outboundEncryptionRatio?: number | null;
  inboundEncryptionRatio?: number | null;
  deliveryErrors?: unknown[];
  feedbackLoops?: unknown[];
};

export function hasPostmasterMetrics(day: MetricDay) {
  return [
    day.spamRate, day.spamRateLow, day.spamRateHigh, day.spfSuccessRatio,
    day.dkimSuccessRatio, day.dmarcSuccessRatio, day.outboundEncryptionRatio, day.inboundEncryptionRatio,
  ].some(value => typeof value === "number" && Number.isFinite(value))
    || !!day.deliveryErrors?.length || !!day.feedbackLoops?.length;
}

export function postmasterFreshness(stats: MetricDay[] | null | undefined, days = 30, now = new Date()) {
  const liveFetchWindow = postmasterWindow(POSTMASTER_HISTORY_DAYS, now);
  const selectedWindow = postmasterWindow(days, now);
  const valid = (stats ?? []).filter(day => day.date <= selectedWindow.endDate);
  const metrics = valid.filter(hasPostmasterMetrics);
  const selected = valid.filter(day => day.date >= selectedWindow.startDate);
  const metricDates = new Set(selected.filter(hasPostmasterMetrics).map(day => day.date));
  return {
    liveFetchDays: POSTMASTER_HISTORY_DAYS,
    liveFetchWindow,
    latestMetricDate: metrics.map(day => day.date).sort().at(-1) ?? null,
    selectedMetricDates: metricDates.size,
    unavailableDates: Math.max(0, days - metricDates.size),
    includesRetainedHistory: selectedWindow.startDate < liveFetchWindow.startDate,
    retainedDates: new Set(selected.filter(day => day.date < liveFetchWindow.startDate).map(day => day.date)).size,
  };
}
