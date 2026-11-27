import { test } from "node:test";
import assert from "node:assert/strict";
import { pool } from "./db";
import { assertCourseVideoJobsReady, enqueueCourseVideoUsingClient } from "./course-bunny-imports";
import { attachCourseBunnyVideo, mapMigration } from "./course-bunny-repository";

// All fixtures live in connection-local temporary tables. No real course or
// migration rows are inserted, updated, or deleted.
test("automatic course import SQL preserves sources, retries, edits and publish state", { skip: !process.env.DATABASE_URL }, async t => {
  const client = await pool.connect();
  try {
    await client.query(`CREATE TEMP TABLE course_lessons (
      id text PRIMARY KEY,course_id text,title text,video_url text,status text DEFAULT 'draft',
      content text DEFAULT 'Keep this lesson content',updated_at timestamp DEFAULT NOW()
    )`);
    await client.query(`CREATE TEMP TABLE course_video_migrations (
      lesson_id text PRIMARY KEY,course_id text,source_url text,library_id text,transfer_title text,
      collection_id text,bunny_id text,status text DEFAULT 'pending',error text,progress int DEFAULT 0,
      source_only boolean DEFAULT false,publish_when_ready boolean DEFAULT false,updated_at timestamp DEFAULT NOW(),
      transcript_status text DEFAULT 'idle'
    )`);
    const lesson = async (id: string, video: string | null = null) =>
      client.query("INSERT INTO course_lessons(id,course_id,title,video_url) VALUES($1,'course','Welcome',$2)", [id, video]);
    const getJob = async (id: string) => (await client.query("SELECT * FROM course_video_migrations WHERE lesson_id=$1", [id])).rows[0];
    const source = "https://vimeo.com/1234567";
    const target = "https://player.mediadelivery.net/embed/123/11111111-1111-4111-8111-111111111111";

    await t.test("a new import privately queues the exact Vimeo source, without embedding it", async () => {
      await lesson("new");
      assert.equal(await enqueueCourseVideoUsingClient(client, "123", "course", "new", source, true), true);
      const job = await getJob("new");
      assert.equal(job.source_url, source);
      assert.equal(job.source_only, true);
      assert.equal(job.publish_when_ready, true);
      assert.equal(job.transcript_status, "pending");
      const row = (await client.query("SELECT * FROM course_lessons WHERE id='new'")).rows[0];
      assert.equal(row.video_url, null);
      assert.equal(row.status, "draft");
    });
    await t.test("reimport keeps an uncertain request and does not create another job", async () => {
      await client.query("UPDATE course_video_migrations SET status='requested' WHERE lesson_id='new'");
      await enqueueCourseVideoUsingClient(client, "123", "course", "new", source);
      assert.equal((await getJob("new")).status, "requested");
      assert.equal((await client.query("SELECT count(*)::int AS n FROM course_video_migrations WHERE lesson_id='new'")).rows[0].n, 1);
    });
    await t.test("existing Bunny videos are never replaced on reimport", async () => {
      await lesson("bunny", target);
      assert.equal(await enqueueCourseVideoUsingClient(client, "123", "course", "bunny", source), false);
      assert.equal(await getJob("bunny"), undefined);
    });
    await t.test("live legacy videos keep their exact original source until the Bunny replacement is ready", async () => {
      await lesson("legacy", source);
      await enqueueCourseVideoUsingClient(client, "123", "course", "legacy", "https://vimeo.com/7654321");
      assert.equal((await getJob("legacy")).source_url, source);
      assert.equal((await getJob("legacy")).source_only, false);
      assert.equal((await client.query("SELECT video_url FROM course_lessons WHERE id='legacy'")).rows[0].video_url, source);
    });
    await t.test("a failed job with a known Bunny copy reuses that copy", async () => {
      await client.query("UPDATE course_video_migrations SET status='failed',bunny_id='known-copy' WHERE lesson_id='new'");
      await enqueueCourseVideoUsingClient(client, "123", "course", "new", source);
      const job = await getJob("new");
      assert.equal(job.status, "processing");
      assert.equal(job.bunny_id, "known-copy");
    });
    await t.test("conflicting new sources roll back rather than discarding existing transfer records", async () => {
      await assert.rejects(enqueueCourseVideoUsingClient(client, "123", "course", "new", "https://vimeo.com/9999999"), /different video transfer/);
      assert.equal((await getJob("new")).source_url, source);
    });
    await t.test("historical records do not queue transcripts just because the feature is enabled", async () => {
      await lesson("historical");
      await client.query("INSERT INTO course_video_migrations(lesson_id,course_id,status) VALUES('historical','course','completed')");
      assert.equal((await getJob("historical")).transcript_status, "idle");
    });
    await t.test("ready Bunny video attaches once, preserving content and the intended published state", async () => {
      const job = mapMigration(await getJob("new"));
      assert.equal(await attachCourseBunnyVideo(client, job, target), true);
      assert.equal(await attachCourseBunnyVideo(client, job, target), true);
      const row = (await client.query("SELECT * FROM course_lessons WHERE id='new'")).rows[0];
      assert.equal(row.video_url, target);
      assert.equal(row.title, "Welcome");
      assert.equal(row.content, "Keep this lesson content");
      assert.equal(row.status, "published");
    });
    await t.test("newer video edits are not overwritten and intentionally draft lessons stay draft", async () => {
      await client.query("UPDATE course_lessons SET video_url='https://example.com/new.mp4' WHERE id='legacy'");
      assert.equal(await attachCourseBunnyVideo(client, mapMigration(await getJob("legacy")), target), false);
      await lesson("draft");
      await enqueueCourseVideoUsingClient(client, "123", "course", "draft", source, false);
      await attachCourseBunnyVideo(client, mapMigration(await getJob("draft")), target);
      assert.equal((await client.query("SELECT status FROM course_lessons WHERE id='draft'")).rows[0].status, "draft");
    });
    await t.test("unfinished imports prevent publishing; completed imports allow it", async () => {
      await assert.rejects(assertCourseVideoJobsReady(client, "course"), /unfinished Bunny video imports/);
      await client.query("UPDATE course_video_migrations SET status='completed'");
      await assert.doesNotReject(assertCourseVideoJobsReady(client, "course"));
    });
  } finally {
    client.release(true); // Closing the connection discards only its temp tables.
    await pool.end();
  }
});
