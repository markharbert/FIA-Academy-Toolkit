// @vitest-environment jsdom
import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, test, vi } from "vitest";
import { CourseBunnyMigration } from "./course-bunny-migration";

const endpoint = "/api/admin/courses/course-1/bunny-migration";
const lessons = [
  { lessonId: "vimeo-lesson", title: "Welcome", videoUrl: "https://vimeo.com/12345", status: "unmigrated" },
  { lessonId: "text-lesson", title: "Text only", videoUrl: null, status: "not_vimeo" },
];

function setup(disabled = false, configured = true, rows = lessons) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ configured, lessons: rows }), { status: 200 });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><CourseBunnyMigration courseId="course-1" disabled={disabled} /></QueryClientProvider>);
  return calls;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test("shows real lesson eligibility and queues only the selected pilot", async () => {
  const calls = setup();
  await screen.findByText("Welcome");
  assert.ok(screen.getByText("Not a Vimeo lesson"));
  const row = screen.getByText("Welcome").closest("li")!;
  fireEvent.click(within(row).getByRole("button"));
  await waitFor(() => assert.equal(calls.filter(call => call.init?.method === "POST").length, 1));
  const sent = calls.find(call => call.init?.method === "POST")!;
  assert.equal(sent.url, endpoint);
  assert.deepEqual(JSON.parse(sent.init!.body as string), { lessonId: "vimeo-lesson" });
});

test("unsaved lesson changes prevent migration writes", async () => {
  const calls = setup(true);
  await screen.findByText("Welcome");
  assert.equal((screen.getByRole("button", { name: "Migrate all Vimeo lessons" }) as HTMLButtonElement).disabled, true);
  assert.equal((within(screen.getByText("Welcome").closest("li")!).getByRole("button") as HTMLButtonElement).disabled, true);
  assert.match(screen.getByText(/Save the current lesson edits/).textContent!, /Save/);
  assert.equal(calls.some(call => call.init?.method === "POST"), false);
});

test("missing Bunny configuration pauses migration with a clear explanation", async () => {
  setup(false, false);
  await screen.findByText(/Bunny Stream is not configured/);
  assert.equal((screen.getByRole("button", { name: "Migrate all Vimeo lessons" }) as HTMLButtonElement).disabled, true);
});

test("restoration uses the specific lesson restore endpoint", async () => {
  const calls = setup(false, true, [{ ...lessons[0], status: "completed" }]);
  fireEvent.click(await screen.findByRole("button", { name: "Restore Vimeo" }));
  await waitFor(() => assert.ok(calls.some(call => call.url === `${endpoint}/vimeo-lesson/restore` && call.init?.method === "POST")));
});
