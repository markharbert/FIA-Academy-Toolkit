// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { BunnyDuplicateScan } from "./bunny-duplicate-scan";
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
test("only an explicit typed confirmation starts an existing-library scan", async () => {
  const fetcher = vi.fn(async (_path, init) => Response.json(init?.method === "POST" ? { queued: 3, total: 4 } : {
    counts: { verified: 1, unavailable: 1 }, review: [{ id: "1", title: "Older video", status: "unavailable", error: "No retained original" }], duplicates: [],
  }));
  vi.stubGlobal("fetch", fetcher);
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><BunnyDuplicateScan /></QueryClientProvider>);
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Bunny duplicate checks/ }));
  await screen.findByText(/No retained original/);
  fireEvent.click(screen.getByRole("button", { name: "Scan existing Bunny videos" }));
  expect((screen.getByRole("button", { name: "Start existing-video scan" }) as HTMLButtonElement).disabled).toBe(true);
  expect(fetcher.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
  fireEvent.change(screen.getByLabelText("Type scan to start"), { target: { value: "scan" } });
  fireEvent.click(screen.getByRole("button", { name: "Start existing-video scan" }));
  await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
  const sent = fetcher.mock.calls.find(([, init]) => init?.method === "POST");
  expect(JSON.parse(sent![1].body)).toEqual({ confirmation: "scan" });
});
