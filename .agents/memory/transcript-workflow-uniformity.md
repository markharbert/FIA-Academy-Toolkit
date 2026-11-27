---
name: Transcript workflow uniformity
description: The required consistency rule for transcript features across courses and Training Library replays.
---

Transcript controls, status information, generation behavior, timestamps, sources, chapters, downloads, replacement, and removal must remain uniform across course lessons and Training Library replays.

**Why:** Admins manage both kinds of training content and need one predictable transcript workflow rather than separate feature sets that drift over time.

**How to apply:** Whenever transcript behavior or presentation changes on either surface, review and update the corresponding course and replay flows together unless the product requirement explicitly distinguishes them.

Fresh-transcript progress responses must bypass response compression, pad each NDJSON event beyond proxy buffering thresholds, flush every event, and emit bounded heartbeat percentages during long AI calls.

**Why:** Compression and reverse proxies can buffer small progress messages, while long AI calls naturally produce no intermediate completion events. Either issue makes the browser appear stuck.

**How to apply:** Keep every fresh-transcript endpoint covered by the compression bypass and shared padded stream writer, and clear its heartbeat timer on every exit path.

The browser must also maintain a monotonic, bounded local estimate while the request is active, because intermediaries may still withhold the server stream.

**Why:** A client-side estimate guarantees visible movement even when no network progress event is delivered; its timer must stop before showing 100% or it can regress the displayed value.

**How to apply:** Keep the estimate inside the shared transcript-generation client, cap it below completion, merge server values with `Math.max`, and clear it before emitting 100%.

Replay transcript replacements, edits, regenerations, and removals must create immutable transcript versions. Keep prior versions for traceability, but search only the explicitly current version through a durable asynchronous chunk index.

**Why:** A replay may be retranscribed or corrected after members have used it. Version history preserves what existed before, while a current-version pointer prevents stale wording from appearing in member search.

**How to apply:** Save the full text, cues, language, source, chapters, and update time before queueing timestamped chunks. Clearing a transcript creates an empty current version rather than deleting history.

Every imported video should receive a transcript automatically: prefer usable Vimeo captions, otherwise generate a timestamped transcript from the audio. Preserve transcripts that already exist.

**Why:** The user wants transcripts included in video imports without a separate manual step while retiring Vimeo as the hosting provider.

**How to apply:** Keep the Vimeo reference as an import source after moving a video to Bunny. Use existing captions before requesting AI transcription, show failures with a retry option, and never assume AI generation is free.

Automatic transcription is for newly imported videos, not an automatic bulk backfill of existing courses in development or production.

**Why:** The user clarified that they only need this to work when importing videos on production and do not need existing videos processed.

**How to apply:** Leave historical migration records idle by default. Explicitly queue transcripts for new imports; do not start a historical backfill on startup or publishing unless requested.