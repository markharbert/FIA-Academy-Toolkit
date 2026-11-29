/** Full-file SHA-256 in bounded chunks off the UI thread; never reads 20 GiB into RAM. */
export function fingerprintVideo(file: File, signal: AbortSignal, progress: (value: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException("Canceled", "AbortError")); return; }
    const worker = new Worker(new URL("./video-fingerprint.worker.ts", import.meta.url), { type: "module" });
    const cleanup = () => { worker.terminate(); signal.removeEventListener("abort", abort); };
    const abort = () => { cleanup(); reject(new DOMException("Canceled", "AbortError")); };
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = event => {
      if (typeof event.data.progress === "number") progress(event.data.progress);
      if (event.data.sha256) { cleanup(); resolve(event.data.sha256); }
      if (event.data.error) { cleanup(); reject(new Error(event.data.error)); }
    };
    worker.onerror = () => { cleanup(); reject(new Error("The file check stopped. No upload was started.")); };
    worker.postMessage(file);
  });
}
