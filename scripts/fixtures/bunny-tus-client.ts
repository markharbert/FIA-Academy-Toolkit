// Keep the real browser XHR/TUS implementation; shorten chunks and retry waits
// so interruption and authorization-expiry tests do not depend on large files.
import { Upload as RealUpload } from "../../node_modules/tus-js-client/lib.esm/browser/index.js";
export class Upload extends RealUpload {
  constructor(file: File, options: any) {
    super(file, { ...options, chunkSize: 64 * 1024, retryDelays: [0, 25, 50] });
  }
}
