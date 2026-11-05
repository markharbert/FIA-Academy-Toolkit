const BUNNY_HOSTS = new Set(["player.mediadelivery.net", "iframe.mediadelivery.net"]);
const VIDEO_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/** Only provider URLs, never arbitrary iframe HTML or a lookalike hostname. */
export function parseBunnyVideoUrl(value?: string | null): { libraryId: string; videoId: string } | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !BUNNY_HOSTS.has(url.hostname) || url.port || url.username || url.password) return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 3 || !["embed", "play"].includes(parts[0]) || !/^[1-9]\d*$/.test(parts[1]) || !VIDEO_ID.test(parts[2])) return null;
    return { libraryId: parts[1], videoId: parts[2].toLowerCase() };
  } catch {
    return null;
  }
}

export function bunnyEmbedUrl(libraryId: string, videoId: string): string {
  if (!/^[1-9]\d*$/.test(libraryId) || !VIDEO_ID.test(videoId)) throw new Error("Invalid Bunny video reference.");
  return `https://player.mediadelivery.net/embed/${libraryId}/${videoId.toLowerCase()}`;
}
