---
name: Vault video hosting direction
description: User's direction to replace Vimeo for Vault Manager videos.
---

For Vault Manager hosting, the user said: "We're not going to be using Vimeo." They approved Bunny Stream with direct uploads from this site into Bunny Collections.

**Why:** The user explicitly requested moving away from Vimeo.

**How to apply:** Use Bunny Stream for new Vault Manager videos. Retain legacy Vimeo playback until existing videos have been migrated; replacing the upload workflow must not break existing replays.

The user also wants course lesson videos moved from Vimeo to Bunny, not only Vault Manager replays.

**Why:** The user stated that courses are switching away from Vimeo and asked about transferring each course’s videos and replacing their lesson links.

**How to apply:** Treat course migration as part of the Bunny hosting direction. A feasibility discussion is not authorization to transfer videos or replace lesson links; obtain approval before running a migration.

ClickFunnels **course imports** should automatically copy their Vimeo videos into Bunny, organize/name them for the course, and attach the Bunny versions. Do not add a separate lesson-level migration panel or a way to restore Vimeo.

**Why:** The user clarified that they are retiring Vimeo and want video transfer to be part of recreating a course, not a separate migration task.

**How to apply:** Treat Vimeo as the source for this import workflow, not its finished playback provider. Report unavailable sources and failed copies clearly; preserve completed Bunny videos on re-import.

Course video titles in Bunny should be the course name followed by the lesson name, for example `Launch — Welcome to The Family`. This naming change is **in Bunny only**, not in Toolkit course or lesson names.

**Why:** The user wants imported videos easy to find in Bunny and explicitly clarified that Toolkit names must stay unchanged.

**How to apply:** Use this format for completed imports and any requested cleanup of existing Bunny titles; preserve the underlying Toolkit titles.

Bunny course folders must use the exact course name shown in the Toolkit, and a course rename in the Toolkit must sync to its Bunny folder. The Toolkit is the source of truth; do not change Toolkit names to match Bunny.

**Why:** The user said matching folder names, including after course renames, are necessary to keep videos organized and easy to find.

**How to apply:** Retain the association when names change; rename the existing Bunny folder rather than creating another folder or adding internal identifiers to its visible name.

Keep Bunny's direct-URL protections enabled. Server-side audio extraction needs the Bunny player referrer, even when the returned HLS playlist has no CDN token authentication.

**Why:** A real upload completed and embedded playback worked, but the same HLS playlist returned HTTP 403 to a server decoder without a referrer. Sending the player referrer allowed decoding without weakening library security.

**How to apply:** Carry provider-specific request requirements through to the media decoder rather than treating an apparently public HLS URL as directly fetchable.

Treat a timeout from Bunny’s remote-fetch API as unknown acceptance, not proof the transfer failed. Reconcile an existing copy before allowing another import request.

**Why:** The remote-fetch endpoint returns a success/status response rather than a reliable video ID or idempotency key. Retrying an uncertain request can create duplicate, billable copies. The migration deliberately favors avoiding duplicates over automatically resubmitting an unconfirmed request.

**How to apply:** Preserve durable import intent across restarts and identify the resulting video using a deterministic migration marker. Do not reset an unconfirmed import to a fresh upload merely because the HTTP request timed out.

For replacing Vault videos, the user chose **Move to Deleted** instead of permanent deletion: "move it to a deleted folder, where it doesn't actually delete it."

**Why:** The user wants old trainings out of the active Bunny collection without losing the recordings.

**How to apply:** Use Bunny's `Deleted` collection for the Vault replacement workflow. Keep the hosted recording; moving it does not revoke existing playback links or stop storage charges. Do not turn ordinary Vault-entry deletion into permanent Bunny-video deletion.

For upload recovery browser tests, isolate Bunny provider records and transfers, but keep normal application login and admin authorization in place.

**Why:** The user requires production records to remain untouched and explicitly prohibits bypassing application authentication during interruption tests.

**How to apply:** Use in-memory provider fixtures or explicitly disposable Bunny resources; never reuse live replay/video records for destructive interruption scenarios.

Do not revive the canceled Bunny fingerprint/duplicate-scan feature.

**Why:** The user explicitly excluded it from further importer work.

**How to apply:** Keep import reliability and recovery changes separate from fingerprinting or duplicate-scanning features.

Legacy Vault migration requires separate operator approvals for copying into a chosen Collection and for switching member playback after review. Never delete Vimeo originals automatically, and do not retire course Vimeo support as part of Vault migration.

**Why:** The user explicitly required reviewed migration, preservation of existing replay data/history, and separate approval for any course Vimeo removal.

**How to apply:** Keep the legacy Vault path until the live copies have been verified. Do not interpret delivery of migration tooling or successful encoding as permission to switch live replay URLs.
