// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { VaultVideoMigration } from "./vault-video-migration";

const tusMock = vi.hoisted(() => ({ options: null as any, starts: 0 }));
vi.mock("tus-js-client", () => ({
  Upload: class {
    constructor(_file: File, options: any) { tusMock.options = options; }
    findPreviousUploads = async () => [];
    start = () => { tusMock.starts++; };
    abort = async () => {};
  },
}));
vi.mock("@/components/bunny-video-player", () => ({
  BunnyVideoPlayer: ({ onPlaybackProgress }: any) => <div>
    <button onClick={() => onPlaybackProgress?.(50)}>Seek without playback</button>
    <button onClick={() => [0, 1, 2].forEach((s) => onPlaybackProgress?.(s))}>Advance playback</button>
  </div>,
}));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: any) => open ? <div>{children}</div> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h2>{children}</h2>,
  DialogDescription: ({ children }: any) => <p>{children}</p>,
}));
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: any) => <select value={value} onChange={(e) => onValueChange(e.target.value)}>{children}</select>,
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: any) => <>{children}</>,
  SelectItem: ({ value, children }: any) => <option value={value}>{children}</option>,
}));

const id = "4738d277-8533-4844-8720-e130df14c2ad";
const videoId = "12345678-1111-4222-8333-123456789abc";
const collectionId = "aaaaaaaa-1111-4222-8333-123456789abc";
const sourceUrl = "https://player.vimeo.com/video/825310213";
const migration = (state: string, extra = {}) => ({
  replayId: id, sourceUrl, sourceKind: "vimeo", collectionId, libraryId: "99", videoId,
  state, error: null, sourceMeta: null, verifiedAt: state === "verified" ? new Date().toISOString() : null,
  completedAt: null, ...extra,
});
let row: any;
let inspectionAvailable: boolean;
let requests: Array<{ url: string; body: any }>;
const json = (body: any) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  row = null;
  inspectionAvailable = true;
  requests = [];
  tusMock.options = null;
  tusMock.starts = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    requests.push({ url, body });
    if (url === "/api/admin/vault-migrations") return json({
      items: [{ id, title: "Existing replay", provider: row?.state === "completed" ? "bunny" : "vimeo", videoUrl: sourceUrl, migration: row }],
      summary: { vimeo: 1, bunny: 0, missing: 0, other: 0 }, canRetireVimeoPicker: false,
    });
    if (url.includes("/collections")) return json({ items: [{ guid: collectionId, name: "Reviewed collection" }], hasMore: false });
    if (url.endsWith("/inspect")) return json({ available: inspectionAvailable, kind: inspectionAvailable ? "original" : null, quality: "source", width: 2560, height: 1440, size: 100, message: inspectionAvailable ? "Original is available" : "Vimeo downloads unavailable" });
    if (url.endsWith("/prepare")) { row = migration("prepared", { sourceKind: body.sourceKind, videoId: null }); return json(row); }
    if (url.endsWith("/verify")) { row = migration("verified"); return json(row); }
    if (url.endsWith("/commit")) { row = migration("completed"); return json(row); }
    if (url.endsWith("/upload")) return json({ videoId, libraryId: "99", expires: 123456, signature: "test-signature", endpoint: "https://video.bunnycdn.com/tusupload" });
    if (url.endsWith("/status")) return json(row);
    throw new Error(`Unexpected request: ${url}`);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function open() {
  const onCommitted = vi.fn();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={qc}><VaultVideoMigration onCommitted={onCommitted} /></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Migrate videos" }));
  fireEvent.click(await screen.findByRole("button", { name: /Existing replay/ }));
  return { onCommitted };
}

test("playback verification and member cutover each require their own review", async () => {
  row = migration("ready");
  const { onCommitted } = await open();
  const verify = screen.getByRole("button", { name: "Confirm playback verification" }) as HTMLButtonElement;
  expect(verify.disabled).toBe(true);
  fireEvent.click(screen.getByLabelText(/I checked audio/));
  fireEvent.click(screen.getByRole("button", { name: "Seek without playback" }));
  expect(verify.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Advance playback" }));
  expect(verify.disabled).toBe(false);
  expect(requests.some((r) => r.url.endsWith("/commit"))).toBe(false);
  fireEvent.click(verify);
  const cutover = await screen.findByRole("button", { name: "Approve cutover for this replay" }) as HTMLButtonElement;
  expect(cutover.disabled).toBe(true);
  fireEvent.click(screen.getByLabelText(/I reviewed and approve replacing/));
  fireEvent.click(cutover);
  await waitFor(() => expect(onCommitted).toHaveBeenCalledOnce());
  expect(requests.filter((r) => r.url.endsWith("/verify"))[0].body).toEqual({ playbackConfirmed: true });
  expect(requests.filter((r) => r.url.endsWith("/commit"))[0].body).toEqual({ reviewed: true });
});

test("unavailable Vimeo download still permits an authorized local original and first upload allocates its target", async () => {
  inspectionAvailable = false;
  await open();
  await screen.findByText("Vimeo downloads unavailable");
  const sourceSelect = screen.getAllByRole("combobox").find((el) => el.textContent?.includes("Upload local original file"))!;
  fireEvent.change(sourceSelect, { target: { value: "original" } });
  const collectionSelect = screen.getAllByRole("combobox").find((el) => el.textContent?.includes("Reviewed collection"))!;
  fireEvent.change(collectionSelect, { target: { value: collectionId } });
  fireEvent.click(screen.getByLabelText(/I approve creating a storage copy/));
  const prepare = screen.getByRole("button", { name: "Approve copy and prepare" }) as HTMLButtonElement;
  expect(prepare.disabled).toBe(false);
  fireEvent.click(prepare);
  const fileInput = await screen.findByLabelText("Original video file");
  fireEvent.change(fileInput, { target: { files: [new File(["original"], "source.mp4", { type: "video/mp4" })] } });
  const upload = screen.getByRole("button", { name: "Upload to migration target" }) as HTMLButtonElement;
  expect(upload.disabled).toBe(false);
  fireEvent.click(upload);
  await waitFor(() => expect(tusMock.starts).toBe(1));
  expect(tusMock.options.headers.VideoId).toBe(videoId);
  expect(tusMock.options.endpoint).toBe("https://video.bunnycdn.com/tusupload");
  expect(requests.find((r) => r.url.endsWith("/prepare"))?.body).toEqual({ collectionId, sourceKind: "original", reviewed: true });
  expect(requests.some((r) => r.url.includes("bunny-upload"))).toBe(false);
});

test("interrupted server copies offer a retry against the recorded target", async () => {
  row = migration("uploading");
  await open();
  expect(screen.getByRole("button", { name: "Resume / retry copy" })).toBeTruthy();
  expect(screen.getByText(/A Vimeo copy may still be active/)).toBeTruthy();
});

test("completed Bunny migrations keep the original comparison link and cutover result visible", async () => {
  row = migration("completed");
  await open();
  expect(screen.getByText(/Cutover complete. The replay now points to Bunny/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open original Vimeo source for comparison" }).getAttribute("href")).toBe(sourceUrl);
  expect(screen.queryByRole("button", { name: "Approve cutover for this replay" })).toBeNull();
});
