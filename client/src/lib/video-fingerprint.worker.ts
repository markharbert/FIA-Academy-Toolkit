import { createSHA256 } from "hash-wasm";

self.onmessage = async (event: MessageEvent<File>) => {
  try {
    const file = event.data;
    const hash = await createSHA256();
    const chunk = 4 * 1024 ** 2;
    for (let offset = 0; offset < file.size; offset += chunk) {
      hash.update(new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer()));
      self.postMessage({ progress: Math.min(100, Math.round((offset + chunk) / file.size * 100)) });
    }
    self.postMessage({ sha256: hash.digest("hex") });
  } catch { self.postMessage({ error: "Could not fingerprint this file. No upload was started." }); }
};
