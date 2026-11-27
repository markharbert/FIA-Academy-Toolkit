// @vitest-environment jsdom
import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen, waitFor, within, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import AdminTrainingLibraryPage from "./admin-training-library";

vi.mock("wouter", () => ({ useLocation: () => ["/admin/training-library", vi.fn()] }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function setup(count = 3, failure = false, deferred = false) {
  let rows = Array.from({ length: count }, (_, i) => ({ id: `replay-${i}`, title: `Training ${i}`, status: "draft" }));
  const posts: any[] = [];
  let release: (() => void) | undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/bulk-delete")) {
      const body = JSON.parse(init?.body as string); posts.push(body);
      if (deferred) await new Promise<void>(resolve => { release = resolve; });
      if (failure) return new Response(JSON.stringify({ message: "Could not confirm deletion. Refresh before retrying." }), { status: 500 });
      const ids = new Set(body.ids);
      const deleted = rows.filter(row => ids.has(row.id)).length;
      rows = rows.filter(row => !ids.has(row.id));
      return new Response(JSON.stringify({ requestedCount: ids.size, deletedCount: deleted, missingCount: ids.size - deleted }));
    }
    return new Response(JSON.stringify(url.includes("categories") ? [] : rows));
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><AdminTrainingLibraryPage /></QueryClientProvider>);
  return { client, posts, release: () => release?.() };
}
async function selectAll(count: number) {
  fireEvent.click(await screen.findByRole("checkbox", { name: `Select all ${count} shown replays` }));
  fireEvent.click(screen.getByRole("button", { name: `Delete selected (${count})` }));
}
function continueToTyping() { fireEvent.click(screen.getByRole("button", { name: "Yes, continue" })); }

test("81 replays require both confirmations and the word delete before one bulk request", async () => {
  const { posts } = setup(81);
  await selectAll(81);
  assert.equal(within(screen.getByRole("list", { name: "Replays selected for deletion" })).getAllByRole("listitem").length, 81);
  assert.equal(posts.length, 0);
  continueToTyping();
  const input = screen.getByLabelText("Type delete");
  const finalButton = screen.getByRole("button", { name: "Delete 81 permanently" });
  assert.ok(finalButton.hasAttribute("disabled"));
  fireEvent.change(input, { target: { value: "remove" } });
  fireEvent.keyDown(input, { key: "Enter" });
  assert.equal(posts.length, 0);
  fireEvent.change(input, { target: { value: "delete" } });
  fireEvent.click(finalButton);
  await screen.findByText("No replays match this view");
  assert.deepEqual(posts, [{ ids: Array.from({ length: 81 }, (_, i) => `replay-${i}`), confirmation: "delete" }]);
  assert.equal(screen.queryByRole("alertdialog"), null);
});
test("filter changes clear selection and select-all includes only the visible matches", async () => {
  const { posts } = setup(12);
  fireEvent.click(await screen.findByRole("checkbox", { name: "Select all 12 shown replays" }));
  fireEvent.change(screen.getByPlaceholderText("Search titles, descriptions, or tags"), { target: { value: "Training 1" } });
  await waitFor(() => assert.ok(screen.getByRole("button", { name: "Delete selected (0)" }).hasAttribute("disabled")));
  await selectAll(3);
  const names = within(screen.getByRole("list", { name: "Replays selected for deletion" })).getAllByRole("listitem").map(item => item.textContent);
  assert.deepEqual(names, ["Training 1", "Training 10", "Training 11"]);
  continueToTyping();
  fireEvent.change(screen.getByLabelText("Type delete"), { target: { value: "delete" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  assert.equal(posts.length, 0);
  fireEvent.click(screen.getByRole("button", { name: "Delete selected (3)" }));
  continueToTyping();
  assert.equal((screen.getByLabelText("Type delete") as HTMLInputElement).value, "");
});
test("individual selection supports a partial select-all and clearing everything", async () => {
  setup();
  fireEvent.click(await screen.findByRole("checkbox", { name: "Select Training 0" }));
  const master = screen.getByRole("checkbox", { name: "Select all 3 shown replays" });
  assert.equal(master.getAttribute("aria-checked"), "mixed");
  fireEvent.click(master);
  assert.equal(master.getAttribute("aria-checked"), "true");
  fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
  assert.ok(screen.getByRole("button", { name: "Delete selected (0)" }).hasAttribute("disabled"));
});
test("a failed delete keeps records and requires both confirmations again", async () => {
  const { posts } = setup(3, true);
  await selectAll(3); continueToTyping();
  fireEvent.change(screen.getByLabelText("Type delete"), { target: { value: "delete" } });
  fireEvent.click(screen.getByRole("button", { name: "Delete 3 permanently" }));
  await screen.findByRole("alert");
  assert.equal(posts.length, 1);
  assert.equal(screen.getAllByRole("checkbox", { hidden: true }).length, 4);
  continueToTyping();
  assert.equal((screen.getByLabelText("Type delete") as HTMLInputElement).value, "");
  assert.ok(screen.getByRole("button", { name: "Delete 3 permanently" }).hasAttribute("disabled"));
});
test("the reviewed snapshot excludes records that arrive while confirmation is open", async () => {
  const { client, posts } = setup(3);
  await selectAll(3);
  await act(async () => { client.setQueryData(["/api/admin/training-replays"], [
    ...Array.from({ length: 3 }, (_, i) => ({ id: `replay-${i}`, title: `Training ${i}`, status: "draft" })),
    { id: "new-record", title: "New arrival", status: "draft" },
  ]); });
  assert.equal(within(screen.getByRole("list", { name: "Replays selected for deletion" })).queryByText("New arrival"), null);
  continueToTyping();
  fireEvent.change(screen.getByLabelText("Type delete"), { target: { value: "delete" } });
  fireEvent.click(screen.getByRole("button", { name: "Delete 3 permanently" }));
  await waitFor(() => assert.equal(posts.length, 1));
  assert.deepEqual(posts[0].ids, ["replay-0", "replay-1", "replay-2"]);
});
test("pending deletion cannot be submitted twice or dismissed", async () => {
  const { posts, release } = setup(3, false, true);
  await selectAll(3); continueToTyping();
  fireEvent.change(screen.getByLabelText("Type delete"), { target: { value: "delete" } });
  fireEvent.click(screen.getByRole("button", { name: "Delete 3 permanently" }));
  await waitFor(() => assert.ok(screen.getByRole("button", { name: "Deleting…" }).hasAttribute("disabled")));
  assert.ok(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled"));
  fireEvent.keyDown(screen.getByLabelText("Type delete"), { key: "Enter" });
  assert.equal(posts.length, 1);
  await act(async () => release());
  await waitFor(() => assert.equal(screen.queryByRole("alertdialog"), null));
});
