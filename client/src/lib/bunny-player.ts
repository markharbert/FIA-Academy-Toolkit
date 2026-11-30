/** Bunny's documented player.js protocol, with scoped listeners and complete cleanup. */
export function connectBunnyPlayer(
  iframe: HTMLIFrameElement,
  onTime: (seconds: number) => void,
  initialTime = 0,
  target: Window = window,
  onPlaybackProgress?: (seconds: number) => void,
) {
  const origin = new URL(iframe.src).origin;
  const listener = `fia-${Math.random().toString(36).slice(2)}`;
  let ready = false;
  let disposed = false;
  let pendingTime = initialTime;
  const send = (method: string, value?: unknown, id?: string) => {
    if (!disposed) iframe.contentWindow?.postMessage(JSON.stringify({
      context: "player.js", version: "0.0.11", method, value, ...(id ? { listener: id } : {}),
    }), origin);
  };
  const seek = (seconds: number) => {
    pendingTime = Math.max(0, seconds);
    if (ready) {
      send("setCurrentTime", pendingTime);
      onTime(pendingTime);
    }
  };
  const receive = (event: MessageEvent) => {
    if (event.origin !== origin || event.source !== iframe.contentWindow || disposed) return;
    let data;
    try { data = typeof event.data === "string" ? JSON.parse(event.data) : event.data; }
    catch { return; }
    if (!data || data.context !== "player.js") return;
    if (data.event === "ready" && !ready) {
      ready = true;
      send("addEventListener", "timeupdate", listener);
      if (pendingTime > 0) seek(pendingTime);
    } else if (data.event === "timeupdate" && Number.isFinite(data.value?.seconds)) {
      onTime(data.value.seconds);
      onPlaybackProgress?.(data.value.seconds);
    }
  };
  const loaded = () => send("addEventListener", "ready", `${listener}-ready`);
  target.addEventListener("message", receive);
  iframe.addEventListener("load", loaded);
  loaded();
  return {
    seek,
    dispose() {
      send("removeEventListener", "timeupdate", listener);
      send("removeEventListener", "ready", `${listener}-ready`);
      disposed = true;
      target.removeEventListener("message", receive);
      iframe.removeEventListener("load", loaded);
    },
  };
}
