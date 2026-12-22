import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

const HEARTBEAT_MS = 5_000;
/** A lock with no heartbeat for this long belongs to a dead or wedged owner. */
const STALE_MS = 30_000;

/**
 * A local process lock prevents two supervisors from dispatching the same
 * database. The owner heartbeats into the row, so a crashed owner whose PID
 * was reused by an unrelated program stops blocking new instances once the
 * heartbeat goes stale, instead of blocking forever.
 */
export function acquireInstanceLock(db: DatabaseSync): () => void {
  const owner = randomUUID();
  db.exec("CREATE TABLE IF NOT EXISTS instance_lock (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, owner TEXT NOT NULL)");
  const columns = db.prepare("PRAGMA table_info(instance_lock)").all() as { name: string }[];
  if (!columns.some(column => column.name === "heartbeat_at")) {
    db.exec("ALTER TABLE instance_lock ADD COLUMN heartbeat_at INTEGER");
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const lock = db.prepare("SELECT pid, heartbeat_at FROM instance_lock WHERE id = 1")
      .get() as { pid: number; heartbeat_at: number | null } | undefined;
    if (lock) {
      const stale = lock.heartbeat_at !== null && Date.now() - lock.heartbeat_at > STALE_MS;
      let alive = true;
      try { process.kill(lock.pid, 0); } catch (error) {
        // A permission error cannot prove that the owner has exited.
        if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
      }
      if (alive && !stale) throw new Error(`Este banco já pertence a um Autopilot ativo (PID ${lock.pid}). Use outra base ou encerre a instância anterior.`);
    }
    db.prepare("INSERT OR REPLACE INTO instance_lock VALUES (1, ?, ?, ?)")
      .run(process.pid, owner, Date.now());
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* original error wins */ }
    throw error;
  }
  const heartbeat = setInterval(() => {
    try {
      db.prepare("UPDATE instance_lock SET heartbeat_at = ? WHERE owner = ?")
        .run(Date.now(), owner);
    } catch { /* database closing during shutdown */ }
  }, HEARTBEAT_MS);
  heartbeat.unref();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    try {
      db.prepare("DELETE FROM instance_lock WHERE owner = ?").run(owner);
    } catch { /* database already closed */ }
  };
}
