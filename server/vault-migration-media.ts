import { BunnyError, BunnyStream } from "./bunny";

function providerUrl(value: string, domains: string[]) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password
    || !domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) {
    throw new BunnyError("The video provider returned an unsupported media address. The existing replay was not changed.");
  }
  return url;
}

/** Follow only provider-owned HTTPS destinations, never user-entered URLs or private hosts. */
export async function openVimeoMigrationSource(link: string, fetcher: typeof fetch = fetch) {
  let url = providerUrl(link, ["vimeo.com", "vimeocdn.com", "akamaized.net"]);
  for (let redirects = 0; redirects <= 5; redirects++) {
    const response = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(6 * 60 * 60 * 1000) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) break;
      url = providerUrl(new URL(location, url).href, ["vimeo.com", "vimeocdn.com", "akamaized.net"]);
      continue;
    }
    if (!response.ok || !response.body || /(?:text\/|application\/json)/i.test(response.headers.get("content-type") || "")) {
      await response.body?.cancel();
      throw new BunnyError("Vimeo download is unavailable or expired. Retry to request a fresh authorized link.");
    }
    return response;
  }
  throw new BunnyError("Vimeo returned too many redirects. Supply the original video file instead.");
}

async function limitedText(response: globalThis.Response, limit = 256 * 1024) {
  if (!response.ok || !response.body) throw new BunnyError("Bunny playback could not be verified. Check playback settings and retry.");
  const reader = response.body.getReader();
  let bytes = 0;
  let result = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return result;
      bytes += value.byteLength;
      if (bytes > limit) throw new BunnyError("Bunny returned an invalid playlist.");
      result += new TextDecoder().decode(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
}

/** An HTTP 200 player shell is not proof of playable media. Check the HLS manifest and a segment. */
export async function probeBunnyMigrationPlayback(bunny: BunnyStream, videoId: string, fetcher: typeof fetch = fetch) {
  const data = await bunny.playData(videoId);
  if (data.enableDRM || !data.videoPlaylistUrl) throw new BunnyError("Bunny did not supply a reviewable, non-DRM playback playlist.", 409);
  const domains = ["b-cdn.net", "mediadelivery.net"];
  const headers = { Referer: bunny.playback(videoId).url };
  let playlist = providerUrl(data.videoPlaylistUrl, domains);
  for (let depth = 0; depth < 3; depth++) {
    const response = await fetcher(playlist, { headers, redirect: "error", signal: AbortSignal.timeout(20_000) });
    const text = await limitedText(response);
    if (!text.trimStart().startsWith("#EXTM3U")) throw new BunnyError("Bunny returned an invalid playback playlist.");
    const uri = text.split(/\r?\n/).map((v) => v.trim()).find((v) => v && !v.startsWith("#"));
    if (!uri) throw new BunnyError("Bunny's playback playlist has no video content.");
    const next = providerUrl(new URL(uri, playlist).href, domains);
    if (text.includes("#EXT-X-STREAM-INF")) { playlist = next; continue; }
    const segment = await fetcher(next, {
      headers: { ...headers, Range: "bytes=0-1023" }, redirect: "error", signal: AbortSignal.timeout(20_000),
    });
    const reader = segment.body?.getReader();
    try {
      if (!segment.ok || !reader) throw new BunnyError("Bunny video segments cannot be played. The replay was not changed.");
      const first = await reader.read();
      if (first.done || !first.value?.length) throw new BunnyError("Bunny returned an empty video segment.");
    } finally {
      // A server may ignore Range; never buffer a full video segment.
      await reader?.cancel().catch(() => {});
    }
    return;
  }
  throw new BunnyError("Bunny returned an unsupported nested playback playlist.");
}
