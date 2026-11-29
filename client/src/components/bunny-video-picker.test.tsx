// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { BunnyVideoPicker } from "./bunny-video-picker";
import { fingerprintVideo } from "@/lib/video-fingerprint";
vi.mock("@/lib/video-fingerprint", () => ({ fingerprintVideo: vi.fn() }));

const { uploads } = vi.hoisted(() => ({ uploads: [] as Array<any> }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("tus-js-client", () => ({
  Upload: class {
    options: any;
    constructor(_file: File, options: any) { this.options = options; uploads.push(this); }
    start() { this.options.onProgress(50, 100); }
    findPreviousUploads() { return Promise.resolve([]); }
    resumeFromPreviousUpload() {}
    abort() { return Promise.resolve(); }
  },
}));

const VIDEO = "94f213ce-487e-4414-826f-c4e2ad38ac16";
const video = { guid: VIDEO, title: "Bunny training replay", status: 4, url: `https://player.mediadelivery.net/embed/12345/${VIDEO}`, thumbnailUrl: null, durationMinutes: 5 };
let configured = true;
let status = 4;
let detailFailure = false;
let calls: Array<{ url: string; init?: RequestInit }> = [];
let existingMatch = false, reviewNeeded = false;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  configured = true; status = 4; detailFailure = false; calls = []; uploads.length = 0;
  existingMatch = false; reviewNeeded = false;
  vi.mocked(fingerprintVideo).mockReset().mockImplementation(async (_file, _signal, progress) => { progress(100); return "a".repeat(64); });
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input); calls.push({ url, init });
    if (url.endsWith("/config")) return json({ configured, missing: configured ? [] : ["BUNNY_STREAM_API_KEY", "BUNNY_STREAM_LIBRARY_ID"] });
    if (url.includes("/collections")) return json({ items: [], hasMore: false });
    if (url.endsWith("/bunny-upload")) {
      const body = JSON.parse(init?.body as string);
      if (reviewNeeded && !body.reviewedVideoIds) return json({ code: "BUNNY_REVIEW_REQUIRED", message: "Some originals cannot be verified.", videos: [{ id: VIDEO, title: "An old training" }], total: 1 }, 409);
      if (existingMatch) return json({ kind: "existing", video: { ...video, status: 4 } }, 201);
      return json({ kind: "upload", videoId: VIDEO, libraryId: "12345", signature: "test-signature", expires: 9999999999, endpoint: "https://video.bunnycdn.com/tusupload", url: video.url, uploadToken: "opaque-claim" }, 201);
    }
    if (url.endsWith(`/videos/${VIDEO}`)) return detailFailure ? json({ message: "Could not reach Bunny" }, 502) : json({ ...video, status });
    return json({ items: [video], hasMore: false });
  }));
  Element.prototype.scrollIntoView = vi.fn();
});

test("a renamed file that already exists is reused without transferring any bytes", async () => {
  existingMatch = true;
  await openPicker();
  fireEvent.change(screen.getByLabelText("Video file"), { target: { files: [new File(["same bytes"], "renamed.mp4", { type: "video/mp4" })] } });
  fireEvent.click(screen.getByRole("button", { name: /Start upload/i }));
  await screen.findByText(/This exact file is already in Bunny/);
  expect(uploads).toHaveLength(0);
  const body = JSON.parse(calls.find(call => call.url.endsWith("/bunny-upload"))!.init!.body as string);
  expect(body.sha256).toBe("a".repeat(64));
});

test("unverifiable older recordings cannot silently permit another upload", async () => {
  reviewNeeded = true;
  await openPicker();
  fireEvent.change(screen.getByLabelText("Video file"), { target: { files: [new File(["new"], "unique.mp4", { type: "video/mp4" })] } });
  fireEvent.click(screen.getByRole("button", { name: /Start upload/i }));
  await screen.findByText("An old training");
  const proceed = screen.getByRole("button", { name: "Continue after manual review" });
  expect((proceed as HTMLButtonElement).disabled).toBe(true);
  expect(uploads).toHaveLength(0);
  fireEvent.click(screen.getByRole("checkbox", { name: /I checked these recordings/ }));
  fireEvent.click(proceed);
  await waitFor(() => expect(uploads).toHaveLength(1));
  expect(vi.mocked(fingerprintVideo)).toHaveBeenCalledOnce();
  expect(calls.filter(call => call.url.endsWith("/bunny-upload"))).toHaveLength(2);
});

test("canceling the fingerprint check never creates a Bunny upload", async () => {
  vi.mocked(fingerprintVideo).mockImplementation((_file, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("Canceled", "AbortError")));
  }));
  await openPicker();
  fireEvent.change(screen.getByLabelText("Video file"), { target: { files: [new File(["new"], "unique.mp4", { type: "video/mp4" })] } });
  fireEvent.click(screen.getByRole("button", { name: /Start upload/i }));
  fireEvent.click(await screen.findByRole("button", { name: "Cancel check" }));
  await screen.findByRole("button", { name: /Start upload/i });
  expect(calls.some(call => call.url.endsWith("/bunny-upload"))).toBe(false);
  expect(uploads).toHaveLength(0);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function openPicker() {
  const selected = vi.fn();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><BunnyVideoPicker replayId="replay1" onSelect={selected} /></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: /Choose Bunny video/ }));
  await waitFor(() => expect(screen.queryByLabelText("Loading Bunny Stream configuration")).toBeNull());
  return selected;
}

test("explains missing setup instead of issuing broken provider requests", async () => {
  configured = false;
  await openPicker();
  expect((await screen.findAllByText(/BUNNY_STREAM_API_KEY/)).length).toBeGreaterThan(0);
  expect(calls.some((call) => call.url.includes("/videos"))).toBe(false);
});

test("selecting a ready library video requires an explicit confirmation", async () => {
  const selected = await openPicker();
  fireEvent.click(await screen.findByText(video.title));
  await waitFor(() => expect(screen.getByRole("button", { name: /^Use video$/i })).toBeTruthy());
  expect(selected).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /^Use video$/i }));
  expect(selected).toHaveBeenCalledWith(video);
});

test("an unfinished video cannot replace the replay", async () => {
  status = 3;
  const selected = await openPicker();
  fireEvent.click(await screen.findByText(video.title));
  expect(await screen.findByText(/still processing/)).toBeTruthy();
  expect(selected).not.toHaveBeenCalled();
});

test("direct upload uses signed credentials and surfaces processing failures", async () => {
  const selected = await openPicker();
  const fileInput = await screen.findByLabelText("Video file");
  const file = new File(["video data"], "training.mp4", { type: "video/mp4" });
  fireEvent.change(fileInput, { target: { files: [file] } });
  fireEvent.click(screen.getByRole("button", { name: /Start upload/i }));
  await waitFor(() => expect(uploads).toHaveLength(1));
  expect(uploads[0].options.headers.VideoId).toBe(VIDEO);
  expect(uploads[0].options.headers.AuthorizationSignature).toBe("test-signature");
  expect(uploads[0].options.metadata.filetype).toBe("video/mp4");
  expect(selected).not.toHaveBeenCalled();
  status = 5;
  uploads[0].options.onSuccess();
  expect(await screen.findByText("Bunny processing failed.")).toBeTruthy();
  expect(selected).not.toHaveBeenCalled();
});
