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

Keep Bunny's direct-URL protections enabled. Server-side audio extraction needs the Bunny player referrer, even when the returned HLS playlist has no CDN token authentication.

**Why:** A real upload completed and embedded playback worked, but the same HLS playlist returned HTTP 403 to a server decoder without a referrer. Sending the player referrer allowed decoding without weakening library security.

**How to apply:** Carry provider-specific request requirements through to the media decoder rather than treating an apparently public HLS URL as directly fetchable.

Treat a timeout from Bunny’s remote-fetch API as unknown acceptance, not proof the transfer failed. Reconcile an existing copy before allowing another import request.

**Why:** The remote-fetch endpoint returns a success/status response rather than a reliable video ID or idempotency key. Retrying an uncertain request can create duplicate, billable copies. The migration deliberately favors avoiding duplicates over automatically resubmitting an unconfirmed request.

**How to apply:** Preserve durable import intent across restarts and identify the resulting video using a deterministic migration marker. Do not reset an unconfirmed import to a fresh upload merely because the HTTP request timed out.
