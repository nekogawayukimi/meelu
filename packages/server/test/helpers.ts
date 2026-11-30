import request from 'supertest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, now } from '../src/db/index.js';
import { SecretBox } from '../src/crypto.js';
import { FakeAgent } from '../src/agentClient.js';
import { createApp } from '../src/app.js';
import { configFrom, type Config } from '../src/config.js';
import { hashPassword } from '../src/auth/passwords.js';
import type { Lookup } from '../src/dns/check.js';

export const ADMIN = { username: 'admin', password: 'correct horse battery staple' };

export async function setup(opts: { cfg?: Partial<Config>; lookup?: Lookup; fetchImpl?: typeof fetch } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'meelu-'));
  const cfg = configFrom({ hostname: 'mail.example.org', dbPath: ':memory:', stagingDir: join(dir, 'staging'), secureCookies: false, mode: 'local', ...opts.cfg });
  const db = openDb(cfg.dbPath);
  const box = SecretBox.random();
  const agent = new FakeAgent();
  db.prepare("INSERT INTO admins (username, password_hash, role, created_at) VALUES (?, ?, 'admin', ?)").run(ADMIN.username, await hashPassword(ADMIN.password), now());
  const app = createApp({ db, cfg, box, agent, lookup: opts.lookup ?? (async () => []), fetchImpl: opts.fetchImpl, loginRateLimit: 1000 });
  return { app, db, box, agent, cfg, dir };
}

/** Logs in and returns an agent carrying the session cookie plus the CSRF token. */
export async function login(app: Parameters<typeof request.agent>[0]) {
  const a = request.agent(app);
  const r = await a.post('/api/v1/auth/login').send(ADMIN).expect(200);
  return { a, csrf: r.body.csrf as string };
}
