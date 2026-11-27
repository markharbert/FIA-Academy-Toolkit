// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BunnyArchiveVideo } from "./bunny-archive-video";
import { forgetBunnyUpload } from "./bunny-video-picker";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
const videoUrl = "https://player.mediadelivery.net/embed/123/11111111-1111-4111-8111-111111111111";
function mount(beforeMove = vi.fn(async () => true), onMoved = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}>
    <BunnyArchiveVideo replayId="replay" videoUrl={videoUrl} beforeMove={beforeMove} onMoved={onMoved} />
  </QueryClientProvider>);
  return { beforeMove, onMoved };
}
function openAndType(value = "move") {
  fireEvent.click(screen.getByRole("button", { name: "Move video to Deleted" }));
  fireEvent.change(screen.getByLabelText("Type move to confirm"), { target: { value } });
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.localStorage.clear(); });

describe("Bunny archive confirmation", () => {
  it("requires the typed word and successful saving before sending the exact snapshot", async () => {
    const saved = { id: "replay", videoUrl: null, status: "draft" };
    const fetcher = vi.fn(async () => Response.json({ replay: saved }));
    vi.stubGlobal("fetch", fetcher);
    const { beforeMove, onMoved } = mount();
    openAndType("delete");
    expect((screen.getByRole("button", { name: "Move to Deleted" }) as HTMLButtonElement).disabled).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Type move to confirm"), { target: { value: " MOVE " } });
    fireEvent.click(screen.getByRole("button", { name: "Move to Deleted" }));
    await waitFor(() => expect(onMoved).toHaveBeenCalledWith(saved));
    expect(beforeMove).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledOnce();
    const [endpoint, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(endpoint).toBe("/api/admin/training-replays/replay/bunny-archive");
    expect(JSON.parse(options.body as string)).toEqual({ videoUrl, confirmation: "move" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("cancel sends no request and reopening requires confirmation again", () => {
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher); mount();
    openAndType();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Move video to Deleted" }));
    expect((screen.getByLabelText("Type move to confirm") as HTMLInputElement).value).toBe("");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not archive if pending editor changes cannot be saved", async () => {
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    const { onMoved } = mount(vi.fn(async () => false));
    openAndType(); fireEvent.click(screen.getByRole("button", { name: "Move to Deleted" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Save your changes"));
    expect(fetcher).not.toHaveBeenCalled(); expect(onMoved).not.toHaveBeenCalled();
  });

  it("keeps the entry intact and requires retyping after a shared-video refusal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ message: "Another replay uses this video." }, { status: 409 })));
    const { onMoved } = mount();
    openAndType(); fireEvent.click(screen.getByRole("button", { name: "Move to Deleted" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Another replay"));
    expect(onMoved).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Type move to confirm") as HTMLInputElement).value).toBe("");
  });

  it("prevents duplicate requests and cancellation while a move is pending", async () => {
    let resolve!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>(done => { resolve = done; }));
    vi.stubGlobal("fetch", fetcher);
    const { onMoved } = mount();
    openAndType(); fireEvent.click(screen.getByRole("button", { name: "Move to Deleted" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("Type move to confirm") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Move to Deleted" }));
    expect(fetcher).toHaveBeenCalledOnce();
    resolve(Response.json({ replay: { videoUrl: null } }));
    await waitFor(() => expect(onMoved).toHaveBeenCalledOnce());
  });

  it("forgets the archived upload without discarding a different saved upload", () => {
    const key = "fia-bunny-upload:replay";
    window.localStorage.setItem(key, JSON.stringify({ replayId: "replay", videoId: "other" }));
    forgetBunnyUpload("replay", "archived");
    expect(window.localStorage.getItem(key)).not.toBeNull();
    forgetBunnyUpload("replay", "other");
    expect(window.localStorage.getItem(key)).toBeNull();
  });
});
