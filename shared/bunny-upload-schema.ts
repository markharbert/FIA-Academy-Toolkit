import { pgTable, text, timestamp, bigint, primaryKey, index } from "drizzle-orm/pg-core";

// Independent of Vault rows: deleting a replay does not delete its hosted recording.
export const bunnyVideoFingerprints = pgTable("bunny_video_fingerprints", {
  libraryId: text("library_id").notNull(),
  videoId: text("video_id").notNull(),
  title: text("title").notNull(),
  sha256: text("sha256"),
  byteSize: bigint("byte_size", { mode: "number" }),
  status: text("status").notNull().default("unverified"),
  error: text("error"),
  lease: text("lease"),
  leaseUntil: timestamp("lease_until"),
  bytesRead: bigint("bytes_read", { mode: "number" }).notNull().default(0),
  hashState: text("hash_state"),
  etag: text("etag"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, table => [
  primaryKey({ columns: [table.libraryId, table.videoId] }),
  index("bunny_fingerprint_hash_idx").on(table.libraryId, table.sha256),
]);

export const bunnyUploadReservations = pgTable("bunny_upload_reservations", {
  libraryId: text("library_id").notNull(),
  sha256: text("sha256").notNull(),
  byteSize: bigint("byte_size", { mode: "number" }).notNull(),
  videoId: text("video_id"),
  state: text("state").notNull().default("creating"),
  owner: text("owner").notNull(),
  leaseUntil: timestamp("lease_until"),
  uploadUrl: text("upload_url"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.libraryId, table.sha256] })]);
