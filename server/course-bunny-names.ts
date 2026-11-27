import type { PoolClient } from "pg";
import { BunnyError, BunnyStream } from "./bunny";
import { courseBunnyVideoTitle } from "./course-bunny-migration";

type CourseAsset = {
  libraryId: string;
  collectionId: string | null;
  bunnyId: string | null;
  lessonTitle: string;
};
type NamingClient = Pick<BunnyStream, "libraryId" | "renameCollection" | "rawVideo" | "renameVideo">;

export async function syncBunnyCourseMetadata(title: string, assets: CourseAsset[], bunny: NamingClient) {
  if (assets.some(asset => asset.libraryId !== bunny.libraryId)) {
    throw new BunnyError("This course has videos in a different Bunny library. Its name was not changed.", 409);
  }
  const collections = new Set(assets.flatMap(asset => asset.collectionId ? [asset.collectionId] : []));
  for (const id of collections) await bunny.renameCollection(id, title);
  const visited = new Set<string>();
  for (const asset of assets) {
    if (!asset.bunnyId || visited.has(asset.bunnyId)) continue;
    visited.add(asset.bunnyId);
    const expected = courseBunnyVideoTitle(title, asset.lessonTitle);
    const video = await bunny.rawVideo(asset.bunnyId);
    if (video.title !== expected) await bunny.renameVideo(asset.bunnyId, expected);
  }
}

// Caller holds the same course lock used by migration and lesson-video edits.
export async function syncStoredCourseBunnyNames(client: PoolClient, courseId: string, title: string) {
  const { rows } = await client.query(`SELECT m.library_id,m.collection_id,m.bunny_id,l.title
    FROM course_video_migrations m JOIN course_lessons l ON l.id=m.lesson_id
    WHERE m.course_id=$1 AND (m.collection_id IS NOT NULL OR m.bunny_id IS NOT NULL)`, [courseId]);
  // Courses without Bunny assets can still be edited without Bunny credentials.
  if (!rows.length) return;
  await syncBunnyCourseMetadata(title, rows.map(row => ({
    libraryId: row.library_id, collectionId: row.collection_id,
    bunnyId: row.bunny_id, lessonTitle: row.title,
  })), new BunnyStream());
}

export async function saveCourseAfterBunnySync<T>(
  oldTitle: string, title: string,
  sync: (name: string) => Promise<void>, save: () => Promise<T>,
): Promise<T> {
  try {
    await sync(title);
    return await save();
  } catch (error) {
    // If either side rejects the change, leave the Toolkit title unchanged and
    // restore remote names already changed by a partially successful sync.
    try { await sync(oldTitle); }
    catch {
      throw new BunnyError("The course was not saved, and Bunny could not restore all names. Retry saving the course to resync its folder and videos.");
    }
    throw error;
  }
}
