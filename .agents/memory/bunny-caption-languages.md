---
name: Bunny caption languages
description: Preserve transcript metadata while normalizing provider-specific language extensions for player captions.
---

Normalize private-use language extensions only in the Bunny caption copy; do not rewrite the saved transcript language.

**Why:** Real Vimeo-imported transcripts use `en-x-autogen`. That is a valid language tag carrying auto-caption provenance, not a different spoken language. Rejecting singleton extensions prevents otherwise usable saved captions from syncing.

**How to apply:** Accept valid BCP 47 tags and use their base language/script/region for Bunny's language code and readable label. Preserve the original metadata for transcript workflows.
