// @vitest-environment jsdom
import { test, expect, afterEach, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BunnyCaptionStatus } from "./bunny-caption-status";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test("shows saved-caption status and retries without calling any transcription endpoint", async () => {
  const calls: Array<{ url: string; method: string }> = [];
  let status = "failed";
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    calls.push({ url, method: init?.method || "GET" });
    if (init?.method === "POST") status = "synced";
    if (init?.method === "DELETE") status = "removed";
    return new Response(JSON.stringify(status !== "failed" ? { status } : { status, message: "Bunny is temporarily unavailable." }), { status: 200 });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><BunnyCaptionStatus endpoint="/api/admin/lessons/lesson/bunny-captions" /></QueryClientProvider>);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Bunny is temporarily unavailable.");
  fireEvent.click(screen.getByRole("button", { name: "Sync saved subtitles" }));
  await screen.findByText("Subtitles synced to Bunny.");
  await waitFor(() => expect(calls.some(c => c.method === "POST")).toBe(true));
  expect(calls.every(c => c.url.endsWith("/bunny-captions"))).toBe(true);
  expect(screen.getByText(/player’s CC menu/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove player subtitles" }));
  await screen.findByText("No Toolkit subtitles on this video.");
  expect(calls.some(c => c.method === "DELETE")).toBe(true);
  client.clear();
});
