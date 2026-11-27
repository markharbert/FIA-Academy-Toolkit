import { test } from "node:test";
import assert from "node:assert/strict";
import { advanceCourseVideoMigration, courseBunnyVideoTitle, type MigrationJob } from "./course-bunny-migration";
import { BunnyError } from "./bunny";

const id = "11111111-1111-4111-8111-111111111111";
function fixture(overrides: Partial<MigrationJob> = {}) {
  const job: MigrationJob = {
    lessonId: "lesson", courseId: "course", sourceUrl: "https://vimeo.com/1234567", libraryId: "123",
    collectionId: "collection", bunnyId: null, transferTitle: "Lesson [FIA lesson]",
    status: "pending", error: null, progress: 0, ...overrides,
  };
  const events: string[] = [];
  let status = 2;
  let found = false;
  let conflict = false;
  let importFails = false;
  let sourceFails = false;
  const deps = {
    courseTitle: "Course",
    lessonTitle: "Lesson",
    chapters: [{ startSeconds: 0, title: "Welcome" }],
    save: async (patch: Partial<MigrationJob>) => { events.push(`save:${patch.status || "metadata"}`); },
    apply: async (url: string) => { events.push(`apply:${url}`); return !conflict; },
    download: async (_video: string, quality?: string) => {
      assert.equal(quality, "highest");
      if (sourceFails) throw new Error("restricted URL must never be exposed");
      return { link: "https://vimeo-download.example/video.mp4", size: 100 };
    },
    bunny: {
      libraryId: "123",
      collections: async () => ({ items: [{ guid: "existing-course", name: "Course [FIA course]" }], hasMore: false }),
      createCollection: async () => { events.push("createCollection"); return { guid: "collection", name: "Course" }; },
      renameCollection: async (_id: string, name: string) => { events.push(`folder:${name}`); },
      findVideo: async () => found ? { guid: id, title: job.transferTitle, status, url: "", thumbnailUrl: null, durationMinutes: 1, collectionId: "collection", encodeProgress: 30 } : null,
      fetchFromUrl: async () => { events.push("import"); if (importFails) throw new Error("timeout"); },
      video: async () => ({ guid: id, title: "Video", status, url: "", thumbnailUrl: null, durationMinutes: 1, collectionId: "collection", encodeProgress: 30 }),
      playData: async () => ({ videoPlaylistUrl: "https://cdn.example/playlist.m3u8" }),
      syncChapters: async () => { events.push("chapters"); return 1; },
      renameVideo: async (_id: string, title: string) => { events.push(`rename:${title}`); },
    },
  };
  return { job, deps, events,
    setStatus: (value: number) => { status = value; },
    found: () => { found = true; },
    conflict: () => { conflict = true; },
    importFails: () => { importFails = true; },
    sourceFails: () => { sourceFails = true; },
  };
}

test("persists import intent before contacting Bunny and leaves the lesson untouched", async () => {
  const f = fixture();
  await advanceCourseVideoMigration(f.job, f.deps);
  assert.deepEqual(f.events, ["save:requested", "import"]);
  assert.equal(f.job.status, "requested");
});

test("an ambiguous import timeout cannot submit duplicate imports on later advances", async () => {
  const f = fixture();
  f.importFails();
  await advanceCourseVideoMigration(f.job, f.deps);
  await advanceCourseVideoMigration(f.job, f.deps);
  assert.equal(f.events.filter(event => event === "import").length, 1);
  assert.equal(f.job.status, "requested");
});

test("reuses an existing Bunny video and waits for processing", async () => {
  const f = fixture();
  f.found();
  await advanceCourseVideoMigration(f.job, f.deps);
  assert.equal(f.job.status, "processing");
  assert.equal(f.job.progress, 30);
  assert.equal(f.job.bunnyId, id);
  assert.equal(f.events.includes("import"), false);
  assert.equal(f.events.some(event => event.startsWith("apply:")), false);
});

test("ready videos sync chapters and only then update the URL", async () => {
  const f = fixture({ bunnyId: id, status: "processing" });
  f.setStatus(4);
  await advanceCourseVideoMigration(f.job, f.deps);
  assert.deepEqual(f.events, ["rename:Course — Lesson", "chapters", `apply:https://player.mediadelivery.net/embed/123/${id}`, "save:completed"]);
  assert.equal(f.job.status, "completed");
});

test("Bunny titles use the course and lesson without changing the reconciliation marker", async () => {
  const f = fixture({ bunnyId: id, status: "processing" });
  f.deps.courseTitle = " Launch ";
  f.deps.lessonTitle = " Welcome to The Family ";
  f.setStatus(4);
  await advanceCourseVideoMigration(f.job, f.deps);
  assert.ok(f.events.includes("rename:Launch — Welcome to The Family"));
  assert.equal(f.job.transferTitle, "Lesson [FIA lesson]");
  assert.equal(f.deps.courseTitle, " Launch ");
  assert.equal(f.deps.lessonTitle, " Welcome to The Family ");
  assert.equal(courseBunnyVideoTitle("Launch", "x".repeat(300)).length, 255);
});

test("a Bunny title update failure is surfaced without completing or copying again", async () => {
  const f = fixture({ bunnyId: id, status: "processing" });
  f.setStatus(4);
  f.deps.bunny.renameVideo = async () => { throw new BunnyError("Bunny could not update the video title."); };
  await advanceCourseVideoMigration(f.job, f.deps);
  assert.equal(f.job.status, "failed");
  assert.match(f.job.error!, /video title/);
  assert.equal(f.events.some(event => event.startsWith("apply:") || event === "import"), false);
});

test("a newer lesson video produces a conflict without marking the lesson migrated", async () => {
  const f = fixture({ bunnyId: id, status: "processing" });
  f.setStatus(4); f.conflict();
  await advanceCourseVideoMigration(f.job, f.deps);
  assert.equal(f.job.status, "conflict");
  assert.match(f.job.error!, /newer video was not replaced/);
});

test("download permission failures keep the Vimeo URL and omit sensitive error details", async () => {
  const f = fixture();
  f.sourceFails();
  await advanceCourseVideoMigration(f.job, f.deps);
  assert.equal(f.job.status, "failed");
  assert.equal(f.job.sourceUrl, "https://vimeo.com/1234567");
  assert.match(f.job.error!, /Vimeo download permissions/);
  assert.equal(f.job.error!.includes("restricted URL"), false);
  assert.equal(f.events.includes("import"), false);
});

test("failed encoding never replaces the lesson video", async () => {
  const f = fixture({ bunnyId: id, status: "processing" });
  f.setStatus(5);
  await advanceCourseVideoMigration(f.job, f.deps);
  assert.equal(f.job.status, "failed");
  assert.equal(f.events.some(event => event.startsWith("apply:")), false);
});

test("a ready video without a playback source is not applied", async () => {
  const f = fixture({ bunnyId: id, status: "processing" });
  f.setStatus(4);
  f.deps.bunny.playData = async () => ({} as any);
  await advanceCourseVideoMigration(f.job, f.deps);
  assert.equal(f.job.status, "failed");
  assert.equal(f.events.some(event => event.startsWith("apply:")), false);
});

test("reuses the course collection and refuses to migrate into a different library", async () => {
  const f = fixture({ collectionId: null });
  await advanceCourseVideoMigration(f.job, f.deps);
  assert.equal(f.job.collectionId, "existing-course");
  assert.equal(f.events.includes("createCollection"), false);
  assert.ok(f.events.includes("folder:Course"));
  const wrong = fixture({ libraryId: "999" });
  await assert.rejects(advanceCourseVideoMigration(wrong.job, wrong.deps), BunnyError);
  assert.equal(wrong.events.length, 0);
});

test("new course folders have the exact course title, without an identifier suffix", async () => {
  const f = fixture({ collectionId: null });
  f.deps.bunny.collections = async () => ({ items: [], hasMore: false });
  f.deps.bunny.createCollection = async (name?: string) => {
    assert.equal(name, "Course");
    f.events.push("createCollection");
    return { guid: "new", name: name! };
  };
  await advanceCourseVideoMigration(f.job, f.deps);
  assert.equal(f.job.collectionId, "new");
  assert.equal(f.events.filter(event => event === "createCollection").length, 1);
});

test("a renamed course reuses its stored folder ID rather than matching another folder by name", async () => {
  const f = fixture({ collectionId: null });
  const deps = { ...f.deps, courseTitle: "Renamed Course", courseCollectionId: "original-folder" };
  deps.bunny.collections = async () => { throw new Error("Must not discover a known folder by its name"); };
  await advanceCourseVideoMigration(f.job, deps);
  assert.equal(f.job.collectionId, "original-folder");
  assert.ok(f.events.includes("folder:Renamed Course"));
  assert.equal(f.events.includes("createCollection"), false);
});
