import type { DB } from './db/index.js';
import { now } from './db/index.js';

export interface Actor {
  /** "admin:<username>", "apikey:<name>" or "system" */
  label: string;
  ip?: string | undefined;
}

export function audit(db: DB, actor: Actor, action: string, target?: string): void {
  db.prepare('INSERT INTO audit_log (ts, actor, action, target, ip) VALUES (?, ?, ?, ?, ?)').run(
    now(),
    actor.label,
    action,
    target ?? null,
    actor.ip ?? null,
  );
}

export function listAudit(db: DB, limit = 100, before?: number) {
  return db
    .prepare(
      `SELECT id, ts, actor, action, target, ip FROM audit_log
       WHERE (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?`,
    )
    .all(before ?? null, before ?? null, Math.min(limit, 500));
}
