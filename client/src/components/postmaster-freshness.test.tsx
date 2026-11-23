// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { PostmasterFreshness } from "./postmaster-freshness";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-23T12:00:00Z"));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("shows no metrics for a completed fetch with empty data", () => {
  render(<PostmasterFreshness stats={[]} days={30} lastFetchedAt="2026-11-23T10:00:00Z" />);
  expect(screen.getByText("Latest available metric date: No metrics available")).toBeTruthy();
  expect(screen.getByText(/0 of 30 selected dates/).textContent).toContain("30 dates have no available metrics");
  expect(screen.getByText(/Last domain fetch/).textContent).toContain("Requested dates: 2026-07-27 to 2026-11-23");
  expect(screen.getByText(/Last domain fetch/).textContent).toContain("does not mean every saved reading was refreshed");
});

it("does not claim a domain was fetched when it never completed", () => {
  render(<PostmasterFreshness stats={null} days={180} lastFetchedAt={null} />);
  expect(screen.getByText(/has not completed a fetch yet/)).toBeTruthy();
  expect(screen.getByText(/0 older dates have retained history/)).toBeTruthy();
});

it("updates coverage when switching ranges and keeps historical ratings explicit", () => {
  const stats = [{ date: "2026-11-21", spamRate: 0 }, { date: "2026-06-01", spamRate: 0.01 }];
  const { rerender } = render(<PostmasterFreshness stats={stats} days={30} lastFetchedAt="2026-11-22T10:00:00Z" />);
  expect(screen.getByText("Latest available metric date: 2026-11-21")).toBeTruthy();
  expect(screen.getByText(/1 of 30 selected dates/)).toBeTruthy();
  expect(screen.queryByText(/This period extends beyond/)).toBeNull();
  rerender(<PostmasterFreshness stats={stats} days={180} lastFetchedAt="2026-11-22T10:00:00Z" />);
  expect(screen.getByText(/2 of 180 selected dates/)).toBeTruthy();
  expect(screen.getByText(/1 older dates have retained history/).textContent).toContain("not refreshed from Google");
  expect(screen.getByText(/Saved domain\/IP reputation ratings are historical/)).toBeTruthy();
  expect(screen.getByText(/2 of 180 selected dates/).textContent).toContain("not zero");
});
