// @vitest-environment jsdom
import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, test, vi } from "vitest";
import { CourseVideoImportStatus } from "./course-video-import-status";

function setup(status: string, lessonId?: string, transcriptStatus?: string) {
  const calls: { url: string; method: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method || "GET" });
    return new Response(JSON.stringify({ configured: true, lessons: [{
      lessonId: "lesson", title: "Welcome", status: init?.method === "POST" && !url.endsWith("retry-transcript") ? "processing" : status,
      transcriptStatus: init?.method === "POST" && url.endsWith("retry-transcript") ? "processing" : transcriptStatus,
      transcriptError: transcriptStatus === "failed" ? "Caption access needs attention." : undefined,
      progress: 35, bunnyUrl: "https://player.mediadelivery.net/embed/123/video",
      error: status === "failed" ? "Vimeo download is not available." : status === "requested" ? "Waiting for Bunny to confirm the requested transfer." : undefined,
    }] }));
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><CourseVideoImportStatus courseId="course" lessonId={lessonId} /></QueryClientProvider>);
  return { calls };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test("completed lesson has no manual migration or Vimeo restoration section", async () => {
  const { calls } = setup("completed", "lesson");
  await waitFor(() => assert.equal(calls.length, 1));
  assert.equal(screen.queryByText(/Move course videos|Restore Vimeo/), null);
  assert.equal(screen.queryByLabelText("Bunny video import status"), null);
  assert.equal(calls.some(call => call.method === "POST"), false);
});
test("shows pending video progress without a manual migration action", async () => {
  setup("processing", "lesson");
  await screen.findByText("Importing video to Bunny · 35%");
  assert.equal(screen.queryByRole("button"), null);
});
test("failed imports explain the problem and retry only that video", async () => {
  const { calls } = setup("failed");
  await screen.findByText(/Vimeo download is not available/);
  fireEvent.click(screen.getByRole("button", { name: "Retry video" }));
  await waitFor(() => assert.ok(calls.some(call => call.url.endsWith("/lesson/retry") && call.method === "POST")));
});
test("course import reports ready only after all videos have completed", async () => {
  setup("completed");
  await screen.findByText("All 1 videos are ready in Bunny");
});
test("uncertain import acceptance is visible and never triggers another upload", async () => {
  const { calls } = setup("requested");
  await screen.findByText(/Waiting for Bunny to confirm/);
  assert.equal(calls.some(call => call.method === "POST"), false);
});
test("a ready video shows transcript progress without reimporting the video", async () => {
  const { calls } = setup("completed", "lesson", "pending");
  await screen.findByText(/Preparing video transcripts/);
  assert.equal(screen.queryByRole("button", { name: "Retry video" }), null);
  assert.equal(calls.some(call => call.method === "POST"), false);
});
test("failed transcripts retry transcription only", async () => {
  const { calls } = setup("completed", "lesson", "failed");
  await screen.findByText(/Caption access needs attention/);
  fireEvent.click(screen.getByRole("button", { name: "Retry transcript" }));
  await waitFor(() => assert.ok(calls.some(call => call.url.endsWith("/lesson/retry-transcript") && call.method === "POST")));
  assert.equal(calls.some(call => call.url.endsWith("/lesson/retry")), false);
});
test("completed or deliberately removed transcripts leave no import panel", async () => {
  const { calls } = setup("completed", "lesson", "skipped");
  await waitFor(() => assert.equal(calls.length, 1));
  assert.equal(screen.queryByLabelText("Bunny video import status"), null);
});
