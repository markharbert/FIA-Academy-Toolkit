import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { bunnyEmbedUrl, parseBunnyVideoUrl } from "../shared/bunny-video";
import { captionLanguage, transcriptWebVtt, TOOLKIT_CAPTION_SUFFIX } from "./bunny-captions";
import type { LessonTranscriptCue } from "../shared/schema";

type BunnyConfig = { apiKey: string; libraryId: string; tokenKey?: string };
export type BunnyRawVideo = {
  guid: string; title: string; status: number; length: number; videoLibraryId: number;
  collectionId?: string; thumbnailUrl?: string | null; encodeProgress?: number;
  captions?: Array<{ srclang: string; label: string }>;
};
type BunnyList<T> = { items: T[]; totalItems: number; currentPage: number; itemsPerPage: number };
type PlayData = { thumbnailUrl?: string; originalUrl?: string; videoPlaylistUrl?: string; enableDRM?: boolean };
type UploadClaim = { actor: string; replay: string; video: string; library: string; expires: number };

export class BunnyError extends Error {
  constructor(message: string, public status = 502) { super(message); }
}

export function bunnyConfiguration() {
  const missing = ["BUNNY_STREAM_API_KEY", "BUNNY_STREAM_LIBRARY_ID"].filter((key) => !process.env[key]?.trim());
  const validLibrary = /^[1-9]\d*$/.test(process.env.BUNNY_STREAM_LIBRARY_ID?.trim() || "");
  return { configured: missing.length === 0 && validLibrary, missing: !validLibrary && !missing.includes("BUNNY_STREAM_LIBRARY_ID") ? [...missing, "BUNNY_STREAM_LIBRARY_ID (must be numeric)"] : missing };
}

function loadConfig(): BunnyConfig {
  if (!bunnyConfiguration().configured) throw new BunnyError("Bunny Stream is not configured. Add BUNNY_STREAM_API_KEY and BUNNY_STREAM_LIBRARY_ID to project Secrets.", 503);
  return {
    apiKey: process.env.BUNNY_STREAM_API_KEY!.trim(),
    libraryId: process.env.BUNNY_STREAM_LIBRARY_ID!.trim(),
    tokenKey: process.env.BUNNY_STREAM_TOKEN_KEY?.trim(),
  };
}

export class BunnyStream {
  constructor(private readonly config = loadConfig(), private readonly fetcher: typeof fetch = fetch) {}

  get libraryId() { return this.config.libraryId; }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    let response: globalThis.Response;
    try {
      response = await this.fetcher(`https://video.bunnycdn.com/library/${this.libraryId}${path}`, {
        ...init,
        headers: { Accept: "application/json", "Content-Type": "application/json", AccessKey: this.config.apiKey },
        signal: AbortSignal.timeout(30_000),
        redirect: "error",
      });
    } catch {
      throw new BunnyError("Bunny Stream could not be reached. Please retry.");
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new BunnyError("Bunny rejected access. Check the video library API key and, for protected playback, BUNNY_STREAM_TOKEN_KEY.");
      if (response.status === 404) throw new BunnyError("This Bunny video or collection was not found.", 404);
      if (response.status === 429) throw new BunnyError("Bunny is receiving too many requests. Please wait and retry.", 429);
      throw new BunnyError(`Bunny Stream could not complete the request (${response.status}).`);
    }
    try { return await response.json() as T; }
    catch { throw new BunnyError("Bunny Stream returned an invalid response."); }
  }

  async collections(page = 1) {
    const result = await this.request<BunnyList<{ guid: string; name: string }>>(`/collections?page=${page}&itemsPerPage=100&orderBy=name`);
    return { items: result.items, hasMore: page * 100 < result.totalItems };
  }

  createCollection(name: string) {
    this.validateCollectionName(name);
    return this.request<{ guid: string; name: string }>("/collections", { method: "POST", body: JSON.stringify({ name }) });
  }

  private validateCollectionName(name: string) {
    if (!name.trim() || name.length > 255) throw new BunnyError("Bunny folder names must contain 1–255 characters. Shorten the course name before syncing or migrating.", 400);
  }

  async renameCollection(id: string, name: string) {
    this.validateCollectionName(name);
    const result = await this.request<{ success: boolean }>(`/collections/${encodeURIComponent(id)}`, {
      method: "POST", body: JSON.stringify({ name }),
    });
    if (!result.success) throw new BunnyError("Bunny could not update the course folder name. Please retry.");
  }

  async fetchFromUrl(url: string, title: string, collectionId: string) {
    const source = new URL(url);
    if (source.protocol !== "https:") throw new BunnyError("Video transfer requires an HTTPS source.", 400);
    const result = await this.request<{ success: boolean }>(
      `/videos/fetch?collectionId=${encodeURIComponent(collectionId)}`,
      { method: "POST", body: JSON.stringify({ url, title }) },
    );
    if (!result.success) throw new BunnyError("Bunny did not accept the video transfer.");
  }

  async findVideo(title: string, collectionId: string) {
    for (let page = 1; page <= 100; page++) {
      const result = await this.videos(page, collectionId, title);
      const match = result.items.find((video) => video.title === title);
      if (match) return match;
      if (!result.hasMore) return null;
    }
    throw new BunnyError("Too many matching videos to safely identify this transfer.");
  }

  async videos(page: number, collection?: string, search?: string) {
    const params = new URLSearchParams({ page: String(page), itemsPerPage: "24", orderBy: "date" });
    if (collection) params.set("collection", collection);
    if (search) params.set("search", search);
    const result = await this.request<BunnyList<BunnyRawVideo>>(`/videos?${params}`);
    return { items: result.items.map((video) => this.publicVideo(video)), hasMore: page * 24 < result.totalItems };
  }

  rawVideo(id: string) {
    return this.request<BunnyRawVideo>(`/videos/${encodeURIComponent(id)}`);
  }

  async renameVideo(id: string, title: string) {
    const result = await this.request<{ success: boolean }>(`/videos/${encodeURIComponent(id)}`, {
      method: "POST", body: JSON.stringify({ title }),
    });
    if (!result.success) throw new BunnyError("Bunny could not update the video title. Please retry.");
  }

  async deletedCollection(create = false): Promise<{ guid: string; name: string } | null> {
    for (let page = 1; page <= 100; page++) {
      const result = await this.collections(page);
      const match = result.items.find(item => item.name.trim().toLowerCase() === "deleted");
      if (match) return match;
      if (!result.hasMore) return create ? await this.createCollection("Deleted") : null;
    }
    throw new BunnyError("The Bunny collection list is too large to safely locate Deleted.");
  }

  async moveVideo(id: string, collectionId: string) {
    const result = await this.request<{ success: boolean }>(`/videos/${encodeURIComponent(id)}`, {
      method: "POST", body: JSON.stringify({ collectionId }),
    });
    if (!result.success) throw new BunnyError("Bunny did not confirm the move. The recording was not deleted; refresh and retry.");
  }

  async selectableVideo(id: string) {
    const video = await this.rawVideo(id);
    if (video.status !== 4) throw new BunnyError("Wait until Bunny finishes processing this video before selecting it.", 409);
    const deleted = await this.deletedCollection();
    if (deleted && video.collectionId === deleted.guid) throw new BunnyError("This recording is in Deleted. Choose an active Bunny video instead.", 409);
    return video;
  }

  publicVideo(video: BunnyRawVideo) {
    return {
      guid: video.guid, title: video.title, status: video.status,
      collectionId: video.collectionId, encodeProgress: video.encodeProgress,
      url: bunnyEmbedUrl(this.libraryId, video.guid),
      thumbnailUrl: video.thumbnailUrl || null,
      durationMinutes: video.length > 0 ? Math.ceil(video.length / 60) : null,
    };
  }

  async video(id: string) { return this.publicVideo(await this.rawVideo(id)); }

  collection(id: string) {
    return this.request<{ guid: string; name: string }>(`/collections/${encodeURIComponent(id)}`);
  }

  createMigrationVideo(title: string, collectionId: string) {
    return this.request<BunnyRawVideo>("/videos", { method: "POST", body: JSON.stringify({ title, collectionId }) });
  }

  async findMigrationVideo(title: string, collectionId: string) {
    const matches: BunnyRawVideo[] = [];
    for (let page = 1; page <= 100; page++) {
      const params = new URLSearchParams({ search: title, collection: collectionId, page: String(page), itemsPerPage: "100" });
      const data = await this.request<BunnyList<BunnyRawVideo>>(`/videos?${params}`);
      matches.push(...data.items.filter((v) => v.title === title && v.collectionId === collectionId));
      if (page * 100 >= data.totalItems) break;
      if (page === 100) throw new BunnyError("Too many matching Bunny videos. Resolve the migration target manually.", 409);
    }
    if (matches.length > 1) throw new BunnyError("More than one migration target exists. Resolve the duplicate in Bunny before continuing.", 409);
    return matches[0];
  }

  migrationUpload(actor: string, replay: string, videoId: string) {
    const claim: UploadClaim = { actor, replay, video: videoId, library: this.libraryId, expires: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60 };
    const encoded = Buffer.from(JSON.stringify(claim)).toString("base64url");
    return this.credentials(videoId, `${encoded}.${this.signClaim(encoded)}`);
  }

  /** Stream to a durable video ID, so an interrupted retry cannot create a second video.
   * Do not use Bunny's fetch API: that API allocates a new video on every attempt.
   */
  async uploadMigrationSource(videoId: string, body: ReadableStream<Uint8Array>, size?: number | null) {
    let response: globalThis.Response;
    try {
      response = await this.fetcher(`https://video.bunnycdn.com/library/${this.libraryId}/videos/${encodeURIComponent(videoId)}`, {
        method: "PUT", headers: { AccessKey: this.config.apiKey, "Content-Type": "application/octet-stream",
          ...(size ? { "Content-Length": String(size) } : {}) },
        body, duplex: "half", redirect: "error", signal: AbortSignal.timeout(6 * 60 * 60 * 1000),
      } as RequestInit & { duplex: string });
    } catch { throw new BunnyError("Video transfer was interrupted. Check status, then retry the same target."); }
    const result = await response.json().catch(() => null) as { success?: boolean } | null;
    if (!response.ok || result?.success !== true) throw new BunnyError("Bunny did not confirm the upload. Check status before retrying.");
  }

  private tokenParameters(videoId: string, expires: number) {
    if (!this.config.tokenKey) return "";
    const token = createHash("sha256").update(`${this.config.tokenKey}${videoId}${expires}`).digest("hex");
    return new URLSearchParams({ token, expires: String(expires) }).toString();
  }

  playback(videoId: string) {
    const expires = Math.floor(Date.now() / 1000) + 6 * 60 * 60;
    const params = new URLSearchParams(this.tokenParameters(videoId, expires));
    params.set("autoplay", "false");
    params.set("preload", "false");
    return { url: `${bunnyEmbedUrl(this.libraryId, videoId)}?${params}`, expires };
  }

  async playData(videoId: string) {
    const params = this.tokenParameters(videoId, Math.floor(Date.now() / 1000) + 6 * 60 * 60);
    return this.request<PlayData>(`/videos/${encodeURIComponent(videoId)}/play${params ? `?${params}` : ""}`);
  }

  async transcriptSource(videoId: string) {
    const [video, data] = await Promise.all([this.rawVideo(videoId), this.playData(videoId)]);
    if (video.status !== 4) throw new BunnyError("Wait until Bunny finishes processing this video before creating its transcript.", 409);
    if (data.enableDRM) throw new BunnyError("Transcription cannot read a DRM-protected Bunny video. Use a non-DRM training library.", 409);
    const link = data.originalUrl || data.videoPlaylistUrl;
    if (!link || new URL(link).protocol !== "https:") throw new BunnyError("Bunny did not provide a playable source for transcription. Check the library's playback settings.");
    return {
      link, durationMinutes: video.length / 60,
      thumbnailUrl: video.thumbnailUrl || data.thumbnailUrl || null,
      // Bunny's Block Direct URL File Access rejects server requests without a referrer.
      referer: bunnyEmbedUrl(this.libraryId, videoId),
    };
  }

  private signClaim(encoded: string) {
    return createHmac("sha256", this.config.apiKey).update(`fia-bunny-upload:${encoded}`).digest("hex");
  }

  private credentials(videoId: string, uploadToken: string) {
    const expires = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
    return {
      videoId, libraryId: this.libraryId, expires, uploadToken,
      signature: createHash("sha256").update(`${this.libraryId}${this.config.apiKey}${expires}${videoId}`).digest("hex"),
      endpoint: "https://video.bunnycdn.com/tusupload", url: bunnyEmbedUrl(this.libraryId, videoId),
    };
  }

  async createUpload(actor: string, replay: string, title: string, collectionId?: string) {
    const video = await this.request<BunnyRawVideo>("/videos", { method: "POST", body: JSON.stringify({ title, ...(collectionId ? { collectionId } : {}) }) });
    const claim: UploadClaim = { actor, replay, video: video.guid, library: this.libraryId, expires: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60 };
    const encoded = Buffer.from(JSON.stringify(claim)).toString("base64url");
    return this.credentials(video.guid, `${encoded}.${this.signClaim(encoded)}`);
  }

  async authorizeUpload(actor: string, replay: string, videoId: string, token: string) {
    try {
      const [encoded, signature, extra] = token.split(".");
      const expected = this.signClaim(encoded);
      if (extra || signature?.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) throw new Error();
      const claim = JSON.parse(Buffer.from(encoded, "base64url").toString()) as UploadClaim;
      if (claim.actor !== actor || claim.replay !== replay || claim.video !== videoId || claim.library !== this.libraryId || claim.expires < Date.now() / 1000) throw new Error();
    } catch {
      throw new BunnyError("This saved upload cannot be resumed by this account. Start a new upload.", 403);
    }
    const video = await this.rawVideo(videoId);
    if (video.status !== 0 && video.status !== 1) throw new BunnyError("This upload has already reached Bunny. Check its processing status instead.", 409);
    return this.credentials(videoId, token);
  }

  async syncChapters(videoId: string, chapters: Array<{ startSeconds: number; title: string }>) {
    const video = await this.rawVideo(videoId);
    const mapped = chapters.slice(0, 200).map((chapter, index, all) => ({
      title: chapter.title.slice(0, 255),
      start: Math.max(0, Math.floor(chapter.startSeconds)),
      end: index + 1 < all.length ? Math.floor(all[index + 1].startSeconds) : Math.floor(video.length),
    })).filter((chapter) => chapter.end > chapter.start && chapter.end <= video.length);
    const result = await this.request<{ success: boolean }>(`/videos/${encodeURIComponent(videoId)}`, {
      method: "POST", body: JSON.stringify({ chapters: mapped }),
    });
    if (!result.success) throw new BunnyError("The transcript was saved, but Bunny could not update its chapter markers.");
    return mapped.length;
  }

  /** Native player captions; no player settings, DRM, chapters or signing keys are changed. */
  async syncCaptions(videoId: string, cues: LessonTranscriptCue[], language?: string | null) {
    let video: BunnyRawVideo;
    try { video = await this.rawVideo(videoId); }
    catch (error) {
      // Removing captions is already satisfied if the recording itself was deleted.
      if (!cues.length && error instanceof BunnyError && error.status === 404) return null;
      throw error;
    }
    const managed = (video.captions || []).filter(c => c.label?.endsWith(TOOLKIT_CAPTION_SUFFIX));
    if (cues.length) {
      if (video.status !== 4) throw new BunnyError("Wait for Bunny video processing before syncing subtitles.", 409);
      const { code, label } = captionLanguage(language);
      // Never overwrite captions uploaded independently in the Bunny dashboard.
      if (video.captions?.some(c => c.srclang.toLowerCase() === code.toLowerCase() && !c.label?.endsWith(TOOLKIT_CAPTION_SUFFIX))) {
        throw new BunnyError("Bunny already has a caption track in this language. Remove or rename that track in Bunny before syncing Toolkit subtitles.", 409);
      }
      const vtt = transcriptWebVtt(cues, video.length);
      // API contract: https://docs.bunny.net/api-reference/stream/manage-videos/add-caption
      const result = await this.request<{ success: boolean; data?: { valid?: boolean } }>(
        `/videos/${encodeURIComponent(videoId)}/captions/${encodeURIComponent(code)}`,
        { method: "POST", body: JSON.stringify({ label, captionsFile: Buffer.from(vtt, "utf8").toString("base64") }) },
      );
      if (!result.success || result.data?.valid === false) throw new BunnyError("Bunny did not accept the subtitles. The saved transcript was not changed.");
      // Upload first, then remove an old language. A failed upload keeps the old track.
      for (const track of managed.filter(c => c.srclang !== code)) await this.removeCaption(videoId, track.srclang);
      return { language: code, label };
    }
    for (const track of managed) await this.removeCaption(videoId, track.srclang);
    return null;
  }

  private async removeCaption(videoId: string, language: string) {
    const result = await this.request<{ success: boolean }>(
      `/videos/${encodeURIComponent(videoId)}/captions/${encodeURIComponent(language)}`, { method: "DELETE" });
    if (!result.success) throw new BunnyError("Bunny could not remove its old subtitles. Please retry.");
  }
}

export function requireConfiguredBunnyReference(url: string) {
  const ref = parseBunnyVideoUrl(url);
  const bunny = new BunnyStream();
  if (!ref || ref.libraryId !== bunny.libraryId) throw new BunnyError("Choose a video from the connected Bunny library.", 400);
  return { bunny, videoId: ref.videoId };
}
