import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CfImportJobs } from "./cf-import-jobs";
import type { CfImportJobSummary } from "@shared/cf-import-jobs";

test("saved Vault import interface", async t => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://example.test" });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, React });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  const { render, fireEvent, waitFor, cleanup } = await import("@testing-library/react");
  const originalFetch = globalThis.fetch;
  const job: CfImportJobSummary = {
    id: "job-a", sourceTitle: "Saved course", status: "completed_with_errors",
    total: 2, succeeded: 1, failed: 1,
    items: [
      { cfId: "good", title: "Saved lesson", state: "succeeded", attempts: 1, recoveryStatus: "recovered" },
      { cfId: "failed", title: "Failed lesson", state: "failed", attempts: 1, recoveryStatus: "unavailable", error: "Lesson access unavailable." },
    ],
  };
  const mount = (data?: { jobs: CfImportJobSummary[] }) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    if (data) queryClient.setQueryData(["/api/admin/cf/import/jobs"], data);
    const view = render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(CfImportJobs)));
    return { ...view, queryClient };
  };
  try {
    await t.test("loads saved jobs after a fresh page mount and shows individual outcomes", async () => {
      globalThis.fetch = async () => Response.json({ jobs: [job] });
      const view = mount();
      await waitFor(() => assert.match(view.container.textContent!, /1 saved · 1 failed/));
      assert.match(view.container.textContent!, /Saved lesson/);
      assert.match(view.container.textContent!, /Lesson access unavailable/);
      assert.equal(view.container.querySelector("progress")?.value, 2);
      assert.equal(view.container.querySelector("a")?.getAttribute("href"), "/admin/training-library");
      cleanup(); view.queryClient.clear();
    });
    await t.test("retry a single lesson sends only its ID; retry all sends no successful IDs", async () => {
      const requests: any[] = [];
      globalThis.fetch = async (_url, init) => {
        if (init?.method === "POST") requests.push(JSON.parse(String(init.body)));
        return Response.json({ jobs: [job] });
      };
      const view = mount({ jobs: [job] });
      fireEvent.click(view.getByRole("button", { name: "Retry lesson", hidden: true }));
      await waitFor(() => assert.deepEqual(requests, [{ lessonIds: ["failed"] }]));
      await waitFor(() => assert.equal(view.getByRole("button", { name: "Retry failed lessons", hidden: true }).hasAttribute("disabled"), false));
      fireEvent.click(view.getByRole("button", { name: "Retry failed lessons", hidden: true }));
      await waitFor(() => assert.deepEqual(requests[1], {}));
      cleanup(); view.queryClient.clear();
    });
    await t.test("active jobs show durable progress without exposing a conflicting retry", async () => {
      const active = { ...job, status: "running" as const };
      globalThis.fetch = async () => Response.json({ jobs: [active] });
      const view = mount({ jobs: [active] });
      assert.match(view.container.textContent!, /Importing/);
      assert.equal(view.container.querySelector("details")?.open, true);
      assert.equal(view.queryByRole("button"), null);
      cleanup(); view.queryClient.clear();
    });
    await t.test("poll and retry errors are visible rather than hiding saved work", async () => {
      globalThis.fetch = async () => new Response("unavailable", { status: 503 });
      const view = mount();
      await waitFor(() => assert.match(view.getByRole("alert").textContent!, /could not be loaded/));
      cleanup(); view.queryClient.clear();
      const retryView = mount({ jobs: [job] });
      fireEvent.click(retryView.getByRole("button", { name: "Retry lesson", hidden: true }));
      await waitFor(() => assert.match(retryView.container.textContent!, /saved progress is unchanged/));
      cleanup(); retryView.queryClient.clear();
    });
  } finally {
    globalThis.fetch = originalFetch;
    cleanup();
    dom.window.close();
  }
});
