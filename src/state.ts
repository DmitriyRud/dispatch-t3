import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

// SQLite provides cross-process exclusion and releases the lock even on abrupt exit.
// Only synchronous read/merge/rename operations belong in this critical section.
export function locked<T>(path: string, run: () => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path + ".lock.db");
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    return run();
  } finally {
    db.close();
  }
}

export function stamp(path: string) {
  try {
    const st = statSync(path, { bigint: true });
    return [st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
  } catch {
    return "";
  }
}
