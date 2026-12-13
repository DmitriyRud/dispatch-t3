import { rmSync } from "node:fs";

const RETRYABLE = new Set(["EPERM", "EBUSY", "ENOTEMPTY"]);

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Remove a temporary directory, tolerating transient file locks (Windows
 * antivirus, indexers or a just-exited child process still holding handles).
 * Retries up to 10 times on EPERM/EBUSY, then makes one last attempt that
 * lets Node retry internally and throws if the directory still cannot go.
 */
export function removeTmpDir(dir: string): void {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE.has(code)) throw error;
      pause(150);
    }
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
