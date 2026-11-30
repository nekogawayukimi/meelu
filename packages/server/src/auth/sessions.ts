import type { DB } from '../db/index.js';
import { now } from '../db/index.js';
import { randomToken, sha256 } from '../crypto.js';

export const SESSION_IDLE_SECONDS = 30 * 60;
export const SESSION_MAX_SECONDS = 12 * 60 * 60;
export const TOTP_STAGE_SECONDS = 5 * 60;

export interface SessionRow {
  id_hash: string;
  admin_id: number;
  csrf_token: string;
  stage: 'totp' | 'full';
  created_at: number;
  last_seen_at: number;
  expires_at: number;
}

export function createSession(db: DB, adminId: number, stage: 'totp' | 'full', ip?: string) {
  const id = randomToken(32);
  const csrf = randomToken(24);
  const t = now();
  const ttl = stage === 'totp' ? TOTP_STAGE_SECONDS : SESSION_MAX_SECONDS;
  db.prepare(
    `INSERT INTO sessions (id_hash, admin_id, csrf_token, stage, ip, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(sha256(id), adminId, csrf, stage, ip ?? null, t, t, t + ttl);
  return { id, csrf };
}

export function findSession(db: DB, id: string): SessionRow | undefined {
  const row = db.prepare('SELECT * FROM sessions WHERE id_hash = ?').get(sha256(id)) as SessionRow | undefined;
  if (!row) return undefined;
  const t = now();
  const idle = row.stage === 'full' && t - row.last_seen_at > SESSION_IDLE_SECONDS;
  if (t > row.expires_at || idle) {
    db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(row.id_hash);
    return undefined;
  }
  db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?').run(t, row.id_hash);
  return row;
}

export function deleteSession(db: DB, id: string): void {
  db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(sha256(id));
}

export function deleteAdminSessions(db: DB, adminId: number): void {
  db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(adminId);
}

export function purgeExpiredSessions(db: DB): void {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
}
