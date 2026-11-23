import { postmasterFreshness, postmasterWindow, POSTMASTER_HISTORY_DAYS } from "@shared/postmaster-freshness";

export function PostmasterFreshness({ stats, days, lastFetchedAt }: {
  stats: Parameters<typeof postmasterFreshness>[0];
  days: number;
  lastFetchedAt: string | null;
}) {
  const data = postmasterFreshness(stats, days);
  const lastWindow = lastFetchedAt ? postmasterWindow(POSTMASTER_HISTORY_DAYS, new Date(lastFetchedAt)) : null;
  return (
    <div className="rounded-xl border border-border bg-muted/30 p-4 text-sm space-y-2" data-testid="postmaster-freshness">
      <p className="font-semibold">Latest available metric date: {data.latestMetricDate ?? "No metrics available"}</p>
      <p className="text-muted-foreground">
        {lastFetchedAt ? `Last domain fetch: ${new Date(lastFetchedAt).toLocaleString()}. Requested dates: ${lastWindow!.startDate} to ${lastWindow!.endDate} (UTC).` : "This domain has not completed a fetch yet."}
        {" "}Refreshes request only the latest {data.liveFetchDays} dates. A fetch time does not mean every saved reading was refreshed.
      </p>
      <p className="text-muted-foreground">
        {data.selectedMetricDates} of {days} selected dates have saved metrics.
        {data.unavailableDates > 0 && ` ${data.unavailableDates} dates have no available metrics.`}
        {" "}Google may delay or omit dates and individual metrics. Missing data is unavailable, not zero; saved values may remain when Google returns no replacement.
      </p>
      {data.includesRetainedHistory && (
        <p className="text-muted-foreground">
          This period extends beyond Google’s {data.liveFetchDays}-date live fetch window.
          {" "}{data.retainedDates} older dates have retained history; these are not refreshed from Google. Older dates without saved history are unavailable.
        </p>
      )}
      <p className="text-muted-foreground">Saved domain/IP reputation ratings are historical. Google’s current API does not refresh these ratings.</p>
    </div>
  );
}
