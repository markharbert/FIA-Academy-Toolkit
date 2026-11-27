import { test, after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "./db";
import { processCourseTranscript } from "./course-transcript-worker";
import { withCourseTranscriptLock } from "./course-transcript-lock";
import { bunnyEmbedUrl } from "../shared/bunny-video";
import { randomUUID } from "node:crypto";

after(() => pool.end());
const transcript = { text: "A useful lesson.", language: "en", source: "Vimeo captions · imported automatically", cues: [{ startSeconds: 0, text: "A useful lesson." }] };

test("automatic transcript jobs protect real lesson data and recover without retranscribing", async t => {
  const expectedUrl = bunnyEmbedUrl("123", "11111111-1111-4111-8111-111111111111");
  const client = await pool.connect();
  try {
    // Session-local tables only: no real course or import job is changed.
    await client.query(`CREATE TEMP TABLE course_lessons (
      id text PRIMARY KEY,title text,content text,video_url text,transcript_text text,
      transcript_language text,transcript_source text,transcript_updated_at timestamp,
      transcript_cues jsonb,transcript_chapters jsonb,transcript_chapters_generated_at timestamp,updated_at timestamp
    )`);
    await client.query(`CREATE TEMP TABLE course_video_migrations (
      lesson_id text PRIMARY KEY,library_id text,bunny_id text,source_url text,status text,
      transcript_status text DEFAULT 'pending',transcript_attempts int DEFAULT 0,
      transcript_error text,transcript_next_attempt_at timestamp,transcript_draft jsonb
    )`);
    let generated = 0, synced = 0;
    const deps = {
      lock: async <T>(_id: string, work: (connection: typeof client) => Promise<T>) => work(client),
      bunny: { libraryId: "123", syncChapters: async () => { synced++; return 1; },
        transcriptSource: async () => { throw new Error("Audio should not be fetched in this test"); } },
      transcript: async () => { generated++; return transcript; },
      chapters: async () => [{ startSeconds: 0, title: "Introduction" }],
    };
    async function reset() {
      await client.query("TRUNCATE course_lessons,course_video_migrations");
      await client.query("INSERT INTO course_lessons (id,title,content,video_url) VALUES ('lesson','Original title','Unsaved-safe content',$1)", [expectedUrl]);
      await client.query("INSERT INTO course_video_migrations (lesson_id,library_id,bunny_id,source_url,status) VALUES ('lesson','123','11111111-1111-4111-8111-111111111111','https://vimeo.com/123456789','completed')");
      generated = 0; synced = 0;
    }
    async function row() { return (await client.query("SELECT * FROM course_video_migrations JOIN course_lessons ON id=lesson_id")).rows[0]; }
    await t.test("imports a timed transcript and chapters without changing the video or lesson content", async () => {
      await reset(); await processCourseTranscript("lesson", deps);
      const result = await row();
      assert.equal(result.transcript_status, "complete");
      assert.equal(result.transcript_text, transcript.text);
      assert.deepEqual(result.transcript_cues, transcript.cues);
      assert.equal(result.title, "Original title");
      assert.equal(result.content, "Unsaved-safe content");
      assert.equal(result.video_url, expectedUrl);
      assert.equal(synced, 1);
      assert.equal(result.transcript_draft, null);
    });
    await t.test("preserves an existing transcript without paying for generation", async () => {
      await reset();
      await client.query("UPDATE course_lessons SET transcript_text='Manually corrected transcript'");
      await processCourseTranscript("lesson", deps);
      assert.equal((await row()).transcript_text, "Manually corrected transcript");
      assert.equal((await row()).transcript_status, "complete");
      assert.equal(generated, 0);
    });
    await t.test("reuses saved generation after a provider failure during chapter sync", async () => {
      await reset();
      await processCourseTranscript("lesson", { ...deps, bunny: { ...deps.bunny, syncChapters: async () => { throw new Error("503 temporarily unavailable"); } } });
      assert.equal((await row()).transcript_status, "pending");
      assert.ok((await row()).transcript_next_attempt_at);
      assert.deepEqual((await row()).transcript_draft, transcript);
      await processCourseTranscript("lesson", deps);
      assert.equal((await row()).transcript_status, "complete");
      assert.equal(generated, 1);
    });
    await t.test("does not attach a transcript if the video changed while generation was running", async () => {
      await reset();
      await processCourseTranscript("lesson", { ...deps, chapters: async () => {
        await client.query("UPDATE course_lessons SET video_url='https://example.invalid/new-video'");
        return [];
      } });
      assert.equal((await row()).transcript_status, "failed");
      assert.equal((await row()).transcript_text, null);
      assert.match((await row()).transcript_error, /Newer edits were preserved/);
    });
    await t.test("keeps a newer manual transcript if another writer changes it", async () => {
      await reset();
      await processCourseTranscript("lesson", { ...deps, chapters: async () => {
        await client.query("UPDATE course_lessons SET transcript_text='Newer correction',transcript_updated_at=NOW()");
        return [];
      } });
      assert.equal((await row()).transcript_text, "Newer correction");
      assert.equal((await row()).transcript_status, "failed");
    });
    await t.test("stops after three temporary failures and never stores upstream secrets", async () => {
      await reset();
      const failing = { ...deps, transcript: async () => { throw new Error("503 quota configuration changed https://private.invalid?token=hidden"); } };
      for (let attempt = 0; attempt < 3; attempt++) await processCourseTranscript("lesson", failing);
      const result = await row();
      assert.equal(result.transcript_attempts, 3);
      assert.equal(result.transcript_status, "failed");
      assert.equal(result.transcript_next_attempt_at, null);
      assert.doesNotMatch(result.transcript_error, /hidden|scheduled/);
    });
    await t.test("does not backfill idle historical videos or regenerate deliberately removed transcripts", async () => {
      for (const status of ["idle", "skipped"]) {
        await reset();
        await client.query("UPDATE course_video_migrations SET transcript_status=$1", [status]);
        await processCourseTranscript("lesson", deps);
        assert.equal((await row()).transcript_text, null);
        assert.equal(generated, 0);
      }
    });
  } finally { client.release(true); }
});

test("manual operations and automatic generation cannot hold the same lesson lock", async () => {
  const id = randomUUID();
  await withCourseTranscriptLock(id, async () => {
    const second = await withCourseTranscriptLock(id, async () => "should not run");
    assert.equal(second, null);
  });
  await assert.rejects(() => withCourseTranscriptLock(id, async () => { throw new Error("interrupted"); }), /interrupted/);
  assert.equal(await withCourseTranscriptLock(id, async () => "released"), "released");
});
