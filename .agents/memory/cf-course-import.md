---
name: CF Course Import
description: How the ClickFunnels → Academy course import tool works, its key design choices, and known constraints.
---

## What was built

A 4-step import UI at `/admin/clickfunnels` (CourseImportCard) backed by 3 server routes and a dedicated CF API client (`server/cf-import-client.ts`).

## Key design decisions

**Pagination**: CF import endpoints use `after=<last_item_id>` cursor pagination (not Link-header pagination used by the enrollment endpoint). Pages stop when a response returns < 20 items.

**Structure fetch is SSE**: `GET /api/admin/cf/import/courses/:cfCourseId/structure` streams progress events as sections and lessons are fetched. Client reads via `fetch` + `ReadableStream` (not `EventSource`, which can't send cookies). Events: `{ type: "progress"|"done"|"error", message?, structure? }`.

**Concurrency cap**: Lesson fetches run at max 3 concurrent requests (`queue.shift()` worker pattern) to avoid CF rate limits.

**Idempotency**: Every imported module gets `external_id = "cf-section-{cfId}"` and every lesson gets `external_id = "cf-lesson-{cfId}"`. For Vault re-imports, existing titles, slugs, publication state, and nonempty content belong to admins, not ClickFunnels refreshes.

**externalId columns**: Added via startup migration (`ALTER TABLE ... ADD COLUMN IF NOT EXISTS external_id TEXT`) to `courses`, `course_modules`, and `course_lessons`. Not tracked in Drizzle schema push (handled by pool.query migration instead).

**Filtered tree logic**: Client computes the filtered tree with `filterTree(roots, selectedIds)`:
- Node in selectedIds → include
- Node NOT in selectedIds but has selected descendants → include as structural container (forced ancestor)
- Client sends the filtered tree to the execute route (no re-fetch needed)

**Promotion**: If a single root module is selected, admins can "promote" it — its children become top-level modules. Applied both in the preview (client-side) and in the execute route (server-side).

**Bonus wrapping**: Loose root-level lessons (not inside any module) are auto-wrapped in a "Bonus" module during import execution.

**Why filteredTree is client-to-server**: Avoids a second CF API round-trip on import. The client serializes and POSTs the pre-filtered tree (~100KB max for 200+ lessons).

## File locations

- `server/cf-import-client.ts` — CF API client (pagination, concurrency, tree building)
- `client/src/components/cf-course-import.tsx` — full 4-step UI card
- Routes added to `server/routes.ts` after the `test-webhook` route (~line 1830)
- Storage methods: `getCourseModuleByExternalId`, `getCourseLessonByExternalId` added to `DatabaseStorage`

## Known constraints

- The workspace ID is cached in process memory. A process restart will re-fetch it.
- CF API field names assumed: `id`, `title`, `parent_id`, `sort_order`, `published_at` for sections; `id`, `title`, `sort_order`, `published_at` for lessons; `id`, `name`/`title` for courses. If CF changes its shape, the normalisation in `cf-import-client.ts` will need updating.
- ClickFunnels documents a single-lesson endpoint with a `body` field, but it has no dedicated course-video resource. Vimeo extraction therefore checks that documented content first, then only same-domain lesson-page HTML. A protected legacy video element that appears in neither cannot be imported automatically; surface it as unavailable rather than guessing a URL.

## Content recovery rule

Recover recognizable lesson HTML into draft content, common video URLs, thumbnails, and resources, but only fill fields that are still empty on re-import.

**Why:** ClickFunnels API bearer authentication can read course structure while protected learner URLs need Customer Center SSO. Learner URLs use the SSO domain and the complete nested section chain, excluding the structural root section; combining only the course and lesson slugs returns a branded 404 shell.

**How to apply:** Render protected pages through SSO as the admin starting the scan, reject sign-in/404 pages, derive the full ancestor route, classify recovery honestly, and preserve existing admin-entered fields and resources.

## Vault recovery checkpoints

Treat each selected Vault lesson as independently recoverable work. A failed lesson must not undo successful drafts, and saving or retrying a recovered lesson must not require another ClickFunnels recovery.

**Why:** Large selections outlive request deadlines; repeating SSO recovery after a save failure wastes the most expensive part of the import. Replay creation, transcript queueing, and the successful-item checkpoint must agree after a crash.

**How to apply:** Preserve recovered content until the replay commit succeeds, commit the success marker with replay changes, and never reset successful items when retrying failures. Reclaim expired work rather than resetting every running job at startup, since another instance may still own it.

## Import performance rule

Keep the SSO browser short-lived and bound the entire selected-lesson recovery step, including Chromium shutdown. SSO cookie recovery does not need Puppeteer's network-event tracking.

**Why:** Production hung in Chromium's `Network.enable` during page creation, and a Vault import exceeded the roughly five-minute request limit. A navigation timeout alone does not cover page creation or browser shutdown.

**How to apply:** Preserve the bounded browser lifecycle and bypass unnecessary network tracking for this cookie-only handoff. Abort upstream recovery when its batch deadline expires; fail before saving unrecoverable lessons, and retain valid previously recovered content when a refresh is unavailable.

Load the course outline from the ClickFunnels API without crawling lesson pages; recover protected page content only for lessons selected at import time.

**Why:** The course has hundreds of server-generated lesson pages, each taking several seconds. Crawling every page before showing the selection screen made a 2–3 second outline load take minutes.

**How to apply:** Keep structure discovery and page recovery as separate phases, reuse one short-lived SSO cookie, and fetch selected pages concurrently without loading page assets.

At execution time, recover directly from the selected tree and its known lesson URLs. Never re-fetch every section and lesson list merely to import a small selection; that makes one-lesson imports scale with the size of the entire source course.

## Replay prefill source priority

Recovered ClickFunnels data must populate the editable Vault replay record, not remain only in the import preview.

**Why:** ClickFunnels often uses one generic site meta description across lessons, while replay-specific text may exist in the lesson body or Vimeo metadata.

**How to apply:** Persist video URL, body content, description, thumbnail, and resources; prefer specific page metadata, then visible intro text, then Vimeo metadata, and never overwrite admin edits.

## Authenticated page request identity

Direct ClickFunnels lesson-page fetches must send the authenticated browser's cookie, User-Agent, and course-page Referer together.

**Why:** Sending only the valid SSO cookie makes the ClickFunnels Cloudflare worker return HTTP 500, which looks like an unavailable lesson and produces an empty import.

**How to apply:** Capture all three values during the SSO browser handoff and preserve them on every concurrent protected-page request.

## Vault category inheritance

Vault imports use the lesson's immediate containing ClickFunnels module as each replay's category, including nested submodules.

**Why:** A nested lesson belongs to its closest module, not the top-level branch; synthetic roots such as “Primary module” are containers only and should never become categories.

**How to apply:** When descending the selected tree, replace the inherited category at every real module, pass no category through structural roots, and preserve categories admins already edited.

## Replay resource link cleanup

Links promoted from recovered lesson HTML become replay resources and the full anchor is removed from replay content.

**Why:** Keeping both copies makes the replay body cluttered and exposes the same download or resource twice.

**How to apply:** Extract valid resource anchors first, then remove the entire anchor node—including visible link text—before sanitizing and saving the recovered content; leave non-resource and navigation elements alone.

## Import-only fresh transcript automation

Vault imports automatically queue fresh Vimeo audio transcription and chapter generation; they do not use existing Vimeo caption tracks for this automatic path.

**Why:** Fresh audio transcription is preferred for accuracy, but processing many imported videos inside the import request would cause timeouts and quota bursts.

**How to apply:** Save imported replay fields first, queue only imported Vimeo replays in persistent database state, process at most two videos and three Gemini segments concurrently, retry transient failures, then generate fresh description and tags from the completed transcript while saving Vimeo duration. Give metadata generation the existing Vault topic vocabulary and require exact-label reuse whenever an existing topic fits; create a new tag only when none is suitable. Leave manual transcript controls unchanged for non-import workflows.
