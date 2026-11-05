---
name: Vault video hosting direction
description: User's direction to replace Vimeo for Vault Manager videos.
---

For Vault Manager hosting, the user said: "We're not going to be using Vimeo." They approved Bunny Stream with direct uploads from this site into Bunny Collections.

**Why:** The user explicitly requested moving away from Vimeo.

**How to apply:** Use Bunny Stream for new Vault Manager videos. Retain legacy Vimeo playback until existing videos have been migrated; replacing the upload workflow must not break existing replays.

Keep Bunny's direct-URL protections enabled. Server-side audio extraction needs the Bunny player referrer, even when the returned HLS playlist has no CDN token authentication.

**Why:** A real upload completed and embedded playback worked, but the same HLS playlist returned HTTP 403 to a server decoder without a referrer. Sending the player referrer allowed decoding without weakening library security.

**How to apply:** Carry provider-specific request requirements through to the media decoder rather than treating an apparently public HLS URL as directly fetchable.
