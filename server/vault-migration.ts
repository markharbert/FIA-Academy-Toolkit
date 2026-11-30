import { BunnyError, BunnyStream } from "./bunny";
import { extractVimeoVideoId, getVimeoMigrationSource } from "./vimeo";
import { parseBunnyVideoUrl } from "../shared/bunny-video";
import type { MigrationStore, VaultMigration } from "./vault-migration-store";
import { openVimeoMigrationSource, probeBunnyMigrationPlayback } from "./vault-migration-media";

export function vaultVideoProvider(url: string | null) {
  if (!url) return "missing" as const;
  if (extractVimeoVideoId(url)) return "vimeo" as const;
  if (parseBunnyVideoUrl(url)) return "bunny" as const;
  return "other" as const;
}

export class VaultMigrationService {
  private activeTransfers = 0;
  constructor(
    private readonly store: MigrationStore,
    private readonly client = () => new BunnyStream(),
    private readonly source = getVimeoMigrationSource,
    private readonly openSource = openVimeoMigrationSource,
    private readonly probe = probeBunnyMigrationPlayback,
  ) {}

  async inventory() {
    const rows = await this.store.inventory();
    const items = rows.map((row) => ({ ...row, provider: vaultVideoProvider(row.videoUrl) }));
    const summary = { vimeo: 0, bunny: 0, missing: 0, other: 0 };
    for (const row of items) summary[row.provider]++;
    return {
      items, summary,
      // Pending, failed, or manually changed targets do not count as verified migration.
      canRetireVimeoPicker: summary.vimeo === 0 && items.some((i) => i.migration?.state === "completed")
        && items.every((i) => !i.migration || (i.migration.state === "completed"
          && parseBunnyVideoUrl(i.videoUrl)?.videoId === i.migration.videoId
          && parseBunnyVideoUrl(i.videoUrl)?.libraryId === i.migration.libraryId)),
    };
  }

  async inspect(id: string) {
    const replay = await this.store.replay(id);
    if (!replay) throw new BunnyError("Replay not found.", 404);
    const vimeo = extractVimeoVideoId(replay.videoUrl || "");
    if (!vimeo) throw new BunnyError("Only existing Vimeo-backed Vault replays can be migrated.", 409);
    try {
      const { link: _link, ...meta } = await this.source(vimeo);
      return { available: true, ...meta, message: meta.kind === "original"
        ? "Vimeo authorized the original source file. Review the destination before copying."
        : "Vimeo authorized a download. This is the highest available resolution, not necessarily the original." };
    } catch (error) {
      // Do not leak expiring URLs or upstream response bodies.
      return { available: false, kind: null, quality: null, width: null, height: null, size: null,
        message: error instanceof Error && error.message.startsWith("Vimeo")
          ? error.message : "Could not check Vimeo downloads. Retry or supply the original file." };
    }
  }

  async prepare(id: string, actor: string, collectionId: string, sourceKind: "vimeo" | "original") {
    return this.store.exclusive(id, async () => {
      const existing = await this.store.get(id);
      if (existing) {
        if (existing.collectionId !== collectionId || existing.sourceKind !== sourceKind) {
          throw new BunnyError("This replay already has a reviewed migration. Resume its existing source and collection; do not create a second target.", 409);
        }
        return existing;
      }
      const replay = await this.store.replay(id);
      if (!replay?.videoUrl || !extractVimeoVideoId(replay.videoUrl)) throw new BunnyError("Choose an existing Vimeo replay.", 409);
      const bunny = this.client();
      await bunny.collection(collectionId);
      let sourceMeta: Record<string, unknown> = { message: "Original file to be supplied by the admin." };
      if (sourceKind === "vimeo") {
        const { link: _link, ...meta } = await this.source(extractVimeoVideoId(replay.videoUrl)!);
        sourceMeta = meta;
      }
      return this.store.insert({
        replayId: id, sourceUrl: replay.videoUrl, sourceKind, collectionId, libraryId: bunny.libraryId,
        state: "prepared", approvedBy: actor, sourceMeta,
      });
    });
  }

  private async current(id: string) {
    const row = await this.store.get(id);
    if (!row) throw new BunnyError("Review and prepare this migration first.", 409);
    const bunny = this.client();
    if (row.libraryId !== bunny.libraryId) throw new BunnyError("The connected Bunny library changed. Reconnect the reviewed library before continuing.", 409);
    return { row, bunny };
  }

  private async unchanged(row: VaultMigration) {
    const replay = await this.store.replay(row.replayId);
    if (replay?.videoUrl !== row.sourceUrl) throw new BunnyError("The replay video changed after approval. Migration stopped without changing that URL.", 409);
  }

  private async allocate(row: VaultMigration, bunny: BunnyStream) {
    if (row.videoId) return row;
    const marker = `Vault migration ${row.replayId}`;
    if (row.state === "allocating") {
      const found = await bunny.findMigrationVideo(marker, row.collectionId);
      if (!found) throw new BunnyError(`The previous target creation was not confirmed. No second video was created. Check Bunny for a video named "${marker}" in the reviewed collection, or create an empty video with that exact title there, then retry.`, 409);
      return this.store.save(row.replayId, { videoId: found.guid, state: "uploading", error: null });
    }
    await this.store.save(row.replayId, { state: "allocating", error: null });
    // Persist allocation intent BEFORE the external side effect. An ambiguous timeout is reconciled by marker, never blindly retried.
    try {
      const video = await bunny.createMigrationVideo(marker, row.collectionId);
      return await this.store.save(row.replayId, { videoId: video.guid, state: "uploading", error: null });
    } catch {
      throw new BunnyError(`Target creation could not be confirmed. Retry to find "${marker}" in Bunny; retry will not create another video.`);
    }
  }

  private async remote(row: VaultMigration, bunny: BunnyStream) {
    const video = await bunny.rawVideo(row.videoId!);
    if (video.collectionId !== row.collectionId || String(video.videoLibraryId) !== row.libraryId) {
      throw new BunnyError("The target video is no longer in the reviewed Bunny library and collection.", 409);
    }
    return video;
  }

  private async failure(id: string, error: unknown) {
    const row = await this.store.get(id);
    if (!row || row.state === "completed") return;
    await this.store.save(id, {
      state: row.state === "allocating" || row.state === "verified" ? row.state : "failed",
      error: error instanceof BunnyError ? error.message : "Video migration could not finish. Check status and retry; the existing replay is unchanged.",
    });
  }

  /** Return as soon as transfer starts, but keep the cross-process lock until all bytes settle.
   * Closing the browser does not cancel the copy. A process restart releases the lock;
   * the next explicit retry reconciles Bunny status and reuses the saved video ID.
   */
  startTransfer(id: string): Promise<VaultMigration> {
    if (this.activeTransfers >= 2) return Promise.reject(new BunnyError("Two video transfers are already running. Wait and retry.", 429));
    this.activeTransfers++;
    return new Promise((resolve, reject) => {
      void this.store.exclusive(id, async () => {
        try {
          let { row, bunny } = await this.current(id);
          if (row.sourceKind !== "vimeo") throw new BunnyError("Supply the original file for this migration.", 409);
          if (row.state === "completed" || row.state === "verified") { resolve(row); return; }
          await this.unchanged(row);
          row = await this.allocate(row, bunny);
          const video = await this.remote(row, bunny);
          if ([2, 3, 4, 7, 8].includes(video.status)) {
            row = await this.store.save(id, { state: video.status === 4 ? "ready" : "processing", error: null });
            resolve(row); return;
          }
          const source = await this.source(extractVimeoVideoId(row.sourceUrl)!); // Fresh URL on every attempt.
          const response = await this.openSource(source.link);
          row = await this.store.save(id, { state: "uploading", error: null, verifiedAt: null, verifiedBy: null });
          resolve(row);
          try {
            await bunny.uploadMigrationSource(row.videoId!, response.body!, Number(response.headers.get("content-length")) || null);
            await this.store.save(id, { state: "processing", error: null });
          } finally { await response.body?.cancel().catch(() => {}); }
        } catch (error) {
          await this.failure(id, error);
          reject(error);
        }
      }).catch(reject).finally(() => { this.activeTransfers--; });
    });
  }

  async originalUpload(id: string, actor: string, size: number) {
    return this.store.exclusive(id, async () => {
      let { row, bunny } = await this.current(id);
      if (row.sourceKind !== "original") throw new BunnyError("This migration was reviewed for a Vimeo download.", 409);
      await this.unchanged(row);
      if (["completed", "verified", "ready", "processing"].includes(row.state)) throw new BunnyError("The original has already reached Bunny. Check status instead.", 409);
      if (row.sourceMeta?.uploadSize && row.sourceMeta.uploadSize !== size) throw new BunnyError("Select the same original file to resume this target.", 409);
      row = await this.allocate(row, bunny);
      const video = await this.remote(row, bunny);
      if (![0, 1, 5, 6].includes(video.status)) throw new BunnyError("Bunny has received this upload. Check status instead.", 409);
      await this.store.save(id, { state: "uploading", error: null, verifiedAt: null, verifiedBy: null, sourceMeta: { ...row.sourceMeta, uploadSize: size } });
      return bunny.migrationUpload(actor, id, row.videoId!);
    });
  }

  async status(id: string) {
    try {
      return await this.store.exclusive(id, async () => {
        let { row, bunny } = await this.current(id);
        if (row.state === "completed" || row.state === "prepared") return row;
        if (!row.videoId && row.state !== "allocating") return row;
        if (!row.videoId) row = await this.allocate(row, bunny);
        const video = await this.remote(row, bunny);
        if ([5, 6].includes(video.status)) return this.store.save(id, { state: "failed", verifiedAt: null, verifiedBy: null, error: "Bunny reported an upload or encoding failure. Retry using the same target." });
        if (video.status === 4 && video.length > 0) return this.store.save(id, { state: row.verifiedAt ? "verified" : "ready", error: null });
        return this.store.save(id, { state: [0, 1].includes(video.status) ? "uploading" : "processing", verifiedAt: null, verifiedBy: null, error: null });
      });
    } catch (error) {
      if (error instanceof BunnyError && error.status === 409 && error.message.includes("busy")) return this.store.get(id);
      throw error;
    }
  }

  async verify(id: string, actor: string) {
    return this.store.exclusive(id, async () => {
      const { row, bunny } = await this.current(id);
      if (!["ready", "verified"].includes(row.state)) throw new BunnyError("Wait for processing, then review playback before verifying.", 409);
      await this.unchanged(row);
      const video = await this.remote(row, bunny);
      if (video.status !== 4 || video.length <= 0) throw new BunnyError("Bunny has not finished a playable video.", 409);
      await this.probe(bunny, row.videoId!);
      return this.store.save(id, { state: "verified", verifiedBy: actor, verifiedAt: new Date(), error: null });
    });
  }

  async commit(id: string) {
    return this.store.exclusive(id, async () => {
      const { row, bunny } = await this.current(id);
      if (row.state === "completed") return row; // Idempotent repeat after a lost response.
      if (row.state !== "verified" || !row.verifiedAt || !row.videoId) throw new BunnyError("Verify playback before switching this replay.", 409);
      await this.unchanged(row);
      const video = await this.remote(row, bunny);
      if (video.status !== 4 || video.length <= 0) throw new BunnyError("Bunny is not ready. The replay was not changed.", 409);
      await this.probe(bunny, row.videoId);
      return this.store.commit(row);
    });
  }
}
