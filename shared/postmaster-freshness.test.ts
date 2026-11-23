import { test } from "node:test";
import assert from "node:assert/strict";
import { postmasterFreshness, postmasterWindow } from "./postmaster-freshness";

const now = new Date("2026-11-23T00:30:00Z");

test("live and selected windows contain exactly the requested UTC calendar dates", () => {
  assert.deepEqual(postmasterWindow(120, now), { startDate: "2026-07-27", endDate: "2026-11-23" });
  assert.deepEqual(postmasterWindow(7, now), { startDate: "2026-11-17", endDate: "2026-11-23" });
});

test("empty and null history have no metric date, not a sync date or zero reading", () => {
  for (const history of [null, undefined, []]) {
    const data = postmasterFreshness(history, 30, now);
    assert.equal(data.latestMetricDate, null);
    assert.equal(data.selectedMetricDates, 0);
    assert.equal(data.unavailableDates, 30);
  }
});

test("partial readings count zero correctly and do not count legacy ratings as current metrics", () => {
  const data = postmasterFreshness([
    { date: "2026-11-23", spamRate: null, ...{ domainReputation: "HIGH", ipReputations: [{ reputation: "HIGH" }] } },
    { date: "2026-11-22", spamRate: 0 },
    { date: "2026-11-20", dkimSuccessRatio: 1 },
    { date: "2026-11-20", spfSuccessRatio: 0.99 },
    { date: "2026-11-24", spamRate: 0.01 },
  ], 7, now);
  assert.equal(data.latestMetricDate, "2026-11-22");
  assert.equal(data.selectedMetricDates, 2);
  assert.equal(data.unavailableDates, 5);
});

test("180 dates distinguish retained history and missing history at the live boundary", () => {
  const history = [
    { date: "2026-07-27", spamRate: 0 },
    { date: "2026-07-26", spamRate: 0.1 },
    { date: "2026-06-01", ...{ domainReputation: "LOW" } },
    { date: "2025-01-01", spamRate: 0.2 },
  ];
  const long = postmasterFreshness(history, 180, now);
  assert.equal(long.includesRetainedHistory, true);
  assert.equal(long.retainedDates, 2);
  assert.equal(long.selectedMetricDates, 2);
  const short = postmasterFreshness(history, 120, now);
  assert.equal(short.includesRetainedHistory, false);
  assert.equal(short.retainedDates, 0);
  assert.equal(short.selectedMetricDates, 1);
  assert.equal(postmasterFreshness([], 180, now).includesRetainedHistory, true);
});

test("the latest available metric may be outside the selected period", () => {
  const data = postmasterFreshness([{ date: "2026-08-01", deliveryErrors: [{ errorRatio: 0.1 }] }], 7, now);
  assert.equal(data.latestMetricDate, "2026-08-01");
  assert.equal(data.selectedMetricDates, 0);
});
