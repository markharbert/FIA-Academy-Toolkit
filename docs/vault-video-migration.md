# Vault Vimeo → Bunny migration

## Read-only live inventory — 2026-11-23

The production database contained 91 replay records: **3 Vimeo videos**, **88 with no video URL**, and no Bunny/other sources. Empty records are not assumed to contain recoverable videos and must not be silently filled or removed.

The authenticated Vimeo API authorized the **original source** for all three videos:

| Replay | Vimeo video | Original resolution | Bytes |
| --- | --- | --- | ---: |
| Boosting Your Business with Short Videos | 825310213 | 2560 × 1440 | 1,092,666,082 |
| Crack The Ad Code With Karine Renaud | 1198261826 | 1440 × 900 | 423,295,110 |
| The Content Multiplier | 1215985273 | 2560 × 1440 | 1,363,679,156 |

Total: **2,879,640,348 bytes** (about 2.9 GB). No originals were copied, deleted, or changed during this inventory. Download authorization is time-sensitive and is rechecked when starting or retrying a copy. No signed download addresses are stored or exposed by the inventory.

The replay model has no stored-original-file field. If a Vimeo download becomes unavailable, an admin may supply their authorized local original instead. This workflow never scrapes the Vimeo player or treats a public playback URL as authorization to download.

## Reviewed operation

After this change is merged and available in the app, open **Vault Manager → Migrate videos** using an admin account.

1. Inspect a Vimeo replay. Review whether the API offers the original or only a downloadable rendition, its resolution, and size.
2. Choose the destination **Bunny Collection** and source (Vimeo original/download or your local original). Approve the extra Bunny storage/delivery cost. This records approval to copy, not permission to switch member playback.
3. Start the copy. Vimeo copies run on the server and survive browser closure. Local originals upload directly to Bunny using resumable TUS; reselect the same file after an interruption. A server restart may require an explicit retry, which reuses the saved Bunny video ID. A restarted server-side PUT may retransmit bytes from the beginning; stage resumption does not promise byte-range resumption of Vimeo downloads.
4. Wait for Bunny to finish processing. Open the preview and check playback, sound, seeking, and correspondence with the original. Record verification. The server independently checks readiness, collection/library, the HLS playlist, and a readable media segment.
5. Separately approve member cutover. The server checks readiness/media again and atomically replaces only the unchanged original `video_url`, plus the normal replay update timestamp. The existing replay ID, URL slug, publication status, transcript versions/cues/chapters, content, resources, nested comments, and completion history stay in place.

No Vimeo DELETE endpoint is called. Keep Vimeo originals as the recovery source. To restore one, an admin can copy the original replay URL shown in the migration record back into the replay editor; do not delete the replay or recreate it.

## Retries and ambiguous allocation

- A persistent migration record is keyed by the existing replay ID. Changing the reviewed source or collection is rejected rather than silently creating another copy.
- A PostgreSQL advisory lock prevents competing copies/cutovers across server instances. Status remains readable during a copy.
- A failed transfer retries the saved target video; a ready target is never uploaded again.
- The remote create call is not idempotent. Before it runs, the app saves its allocation intent and uses the exact remote title `Vault migration <replay-id>`. If the response is lost, retries search that exact title and collection instead of creating a second video.
- If Bunny has not exposed the result, wait and check again. If creation demonstrably never succeeded, create an empty video with the exact title in the reviewed Bunny Collection, then retry to adopt it. Multiple matching targets stop migration for manual resolution. The app never guesses or automatically deletes a target.
- If someone edits the replay video during migration, cutover stops without replacing the newer URL. Resolve that source conflict manually; do not create another replay.

## Vimeo retirement gate

Keep legacy Vault playback and the remaining Vault-only Vimeo picker implementation until the live inventory has no Vimeo sources and every migration has completed, verified cutover to its recorded target. The inventory exposes `canRetireVimeoPicker` only for that condition. Retirement is a subsequent code removal after the operator verifies the live results; this change deliberately does not remove the picker ahead of those results.

**Course Vimeo support is outside this migration and remains unchanged.**

## Verification commands

```sh
node --import tsx --test server/vault-migration.test.ts server/vault-migration-routes.test.ts server/bunny.test.ts client/src/lib/bunny-player.test.ts
VAULT_MIGRATION_DB_TEST=1 node --import tsx --test server/vault-migration-store.test.ts
npx vitest run client/src/components/vault-video-migration.test.tsx
```

The opt-in database check creates and cleans up only its own development fixtures and never calls a video provider.
