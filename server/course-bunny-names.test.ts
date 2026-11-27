import { test } from "node:test";
import assert from "node:assert/strict";
import { saveCourseAfterBunnySync, syncBunnyCourseMetadata } from "./course-bunny-names";

function fixture() {
  const calls: string[] = [];
  const assets = [
    { libraryId: "123", collectionId: "folder", bunnyId: "one", lessonTitle: "Welcome" },
    { libraryId: "123", collectionId: "folder", bunnyId: "two", lessonTitle: "Next Steps" },
    { libraryId: "123", collectionId: "folder", bunnyId: null, lessonTitle: "Not downloaded yet" },
  ];
  const bunny = {
    libraryId: "123",
    renameCollection: async (id: string, name: string) => { calls.push(`folder:${id}:${name}`); },
    rawVideo: async (id: string) => ({ guid: id, title: "Old course — Lesson", status: 4, length: 100, videoLibraryId: 123 }),
    renameVideo: async (id: string, title: string) => { calls.push(`video:${id}:${title}`); },
  };
  return { calls, assets, bunny };
}

test("course renames update the existing folder once and preserve lesson names", async () => {
  const f = fixture();
  const before = JSON.stringify(f.assets);
  await syncBunnyCourseMetadata("Launch Updated", f.assets, f.bunny);
  assert.deepEqual(f.calls, ["folder:folder:Launch Updated", "video:one:Launch Updated — Welcome", "video:two:Launch Updated — Next Steps"]);
  assert.equal(JSON.stringify(f.assets), before);
});

test("unrelated libraries are rejected before making remote changes", async () => {
  const f = fixture();
  f.assets[1].libraryId = "another-library";
  await assert.rejects(syncBunnyCourseMetadata("New", f.assets, f.bunny), /different Bunny library/);
  assert.deepEqual(f.calls, []);
});

test("names already in sync do not rewrite Bunny videos", async () => {
  const f = fixture();
  f.bunny.rawVideo = async (id: string) => ({ guid: id, title: `Launch — ${id === "one" ? "Welcome" : "Next Steps"}`, status: 4, length: 100, videoLibraryId: 123 });
  await syncBunnyCourseMetadata("Launch", f.assets, f.bunny);
  assert.deepEqual(f.calls, ["folder:folder:Launch"]);
});

test("the Toolkit course is saved only after Bunny is synced", async () => {
  const calls: string[] = [];
  const result = await saveCourseAfterBunnySync("Old", "New",
    async title => { calls.push(`sync:${title}`); },
    async () => { calls.push("save"); return "saved"; });
  assert.equal(result, "saved");
  assert.deepEqual(calls, ["sync:New", "save"]);
});

test("partial remote failure restores old names without saving the Toolkit course", async () => {
  const calls: string[] = [];
  await assert.rejects(saveCourseAfterBunnySync("Old", "New", async title => {
    calls.push(`sync:${title}`);
    if (title === "New") throw new Error("remote update failed");
  }, async () => { calls.push("save"); }), /remote update failed/);
  assert.deepEqual(calls, ["sync:New", "sync:Old"]);
});

test("database save failure restores Bunny names and failed recovery is explicit", async () => {
  const calls: string[] = [];
  await assert.rejects(saveCourseAfterBunnySync("Old", "New",
    async title => { calls.push(title); },
    async () => { throw new Error("database failed"); }), /database failed/);
  assert.deepEqual(calls, ["New", "Old"]);
  await assert.rejects(saveCourseAfterBunnySync("Old", "New",
    async () => { throw new Error("offline"); },
    async () => "must not save"), /Retry saving the course/);
});
