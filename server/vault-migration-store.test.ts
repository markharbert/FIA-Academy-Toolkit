import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "./db";
import { PgMigrationStore } from "./vault-migration-store";
import { bunnyEmbedUrl } from "../shared/bunny-video";

// Opt in against the task's development DB only; no live videos or provider calls.
test("database cutover preserves the replay, transcripts, resources, comments and completion history",
  { skip: process.env.VAULT_MIGRATION_DB_TEST !== "1" || process.env.NODE_ENV === "production" }, async () => {
    const replay = randomUUID();
    const member = randomUUID();
    const video = randomUUID();
    const store = new PgMigrationStore();
    const original = "https://player.vimeo.com/video/825310213";
    try {
      await pool.query("INSERT INTO users (id, display_name) VALUES ($1, $2)", [member, "Migration test fixture"]);
      await pool.query(`INSERT INTO training_replays
        (id, title, slug, video_url, description, content, transcript_text, transcript_chapters, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [replay, "Migration test fixture", `migration-test-${replay}`, original, "Keep description",
        "<p>Keep content</p>", "Keep transcript", JSON.stringify([{ title: "Opening", startSeconds: 0 }]), "published"]);
      await pool.query("INSERT INTO training_replay_resources (replay_id, name, url) VALUES ($1, $2, $3)",
        [replay, "Keep resource", "https://example.com/resource"]);
      const comment = await pool.query("INSERT INTO training_replay_comments (replay_id, user_id, body) VALUES ($1, $2, $3) RETURNING id",
        [replay, member, "Keep comment"]);
      await pool.query("INSERT INTO training_replay_comments (replay_id, user_id, body, parent_comment_id) VALUES ($1, $2, $3, $4)",
        [replay, member, "Keep nested reply", comment.rows[0].id]);
      await pool.query("INSERT INTO training_replay_progress (replay_id, user_id, completed_at) VALUES ($1, $2, CURRENT_TIMESTAMP)",
        [replay, member]);
      const beforeReplay = (await pool.query("SELECT * FROM training_replays WHERE id = $1", [replay])).rows[0];
      const related = async () => ({
        resources: (await pool.query("SELECT * FROM training_replay_resources WHERE replay_id = $1 ORDER BY id", [replay])).rows,
        comments: (await pool.query("SELECT * FROM training_replay_comments WHERE replay_id = $1 ORDER BY id", [replay])).rows,
        progress: (await pool.query("SELECT * FROM training_replay_progress WHERE replay_id = $1 ORDER BY id", [replay])).rows,
      });
      const beforeRelated = await related();
      const row = await store.insert({
        replayId: replay, sourceUrl: original, sourceKind: "vimeo", collectionId: randomUUID(),
        libraryId: "99", videoId: video, state: "verified", approvedBy: member, verifiedBy: member, verifiedAt: new Date(),
      });
      // A separate store models another application instance and must see the lock.
      const other = new PgMigrationStore();
      await store.exclusive(replay, async () => {
        await assert.rejects(other.exclusive(replay, async () => {}), /busy/);
        assert.equal((await store.get(replay))?.state, "verified");
        await store.commit(row);
      });
      const afterReplay = (await pool.query("SELECT * FROM training_replays WHERE id = $1", [replay])).rows[0];
      assert.equal(afterReplay.video_url, bunnyEmbedUrl("99", video));
      delete beforeReplay.video_url; delete beforeReplay.updated_at;
      delete afterReplay.video_url; delete afterReplay.updated_at;
      assert.deepEqual(afterReplay, beforeReplay);
      assert.deepEqual(await related(), beforeRelated);
      assert.equal((await store.get(replay))?.state, "completed");

      // Race the editor immediately before the DB write, after service checks.
      await pool.query("UPDATE training_replays SET video_url = $2 WHERE id = $1", [replay, "https://vimeo.com/99999"]);
      await store.save(replay, { state: "verified", completedAt: null });
      await assert.rejects(store.commit(row), /changed after migration approval/);
      assert.equal((await store.get(replay))?.state, "verified", "both DB writes roll back on a source mismatch");
      assert.equal((await store.replay(replay))?.videoUrl, "https://vimeo.com/99999");
    } finally {
      await pool.query("DELETE FROM training_replays WHERE id = $1", [replay]);
      await pool.query("DELETE FROM users WHERE id = $1", [member]);
      await pool.end();
    }
  });
