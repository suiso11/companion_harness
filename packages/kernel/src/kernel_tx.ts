import type Database from "better-sqlite3";

/** Nested transaction branch using a fixed caller-owned SAVEPOINT name. */
export function withSavepointTx<T>(
  db: Database.Database,
  savepoint: string,
  fn: () => T,
): T {
  db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const out = fn();
    db.exec(`RELEASE ${savepoint}`);
    return out;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${savepoint}`);
    } catch {
      // Best effort: the original error carries the failure.
    }
    try {
      db.exec(`RELEASE ${savepoint}`);
    } catch {
      // Best effort: the original error carries the failure.
    }
    throw error;
  }
}
