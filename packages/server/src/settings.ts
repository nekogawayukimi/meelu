import type { DB } from './db/index.js';
import { Mode } from './config.js';

export function getSetting(db: DB, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(db: DB, key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

export function getMode(db: DB, fallback: Mode): Mode {
  const v = getSetting(db, 'mode');
  return v ? Mode.parse(v) : fallback;
}
