import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, login } from './helpers.js';
import { createApp, type Ctx } from '../src/app.js';
import { FakeAgent, type AgentRequest, type AgentResponse } from '../src/agentClient.js';
import { encryptBackup, decryptBackup } from '../src/services/backup.js';
import { checkBlacklists } from '../src/services/monitoring.js';
import { createApiKey } from '../src/auth/apikeys.js';

class ScriptedAgent extends FakeAgent {
  constructor(private readonly replies: Partial<Record<AgentRequest['action'], AgentResponse>>) {
    super();
  }
  override async call(req: AgentRequest): Promise<AgentResponse> {
    this.calls.push(req);
    return this.replies[req.action] ?? { ok: true };
  }
}

describe('supervision', () => {
  it('file d’attente : lecture avec stats:read, purge et suppression réservées aux admins', async () => {
    const agent = new ScriptedAgent({ 'queue-list': { ok: true, data: { items: [{ id: 'A1B2C3D4E5', queue: 'deferred' }] } } });
    const s = await setup({ agent });
    const { key } = createApiKey(s.db, { name: 'mon', scopes: ['stats:read'], allowedIps: [], expiresAt: null });
    const r = await request(s.app).get('/api/v1/system/queue').set({ Authorization: `Bearer ${key}` }).expect(200);
    expect(r.body).toEqual([{ id: 'A1B2C3D4E5', queue: 'deferred' }]);
    await request(s.app).delete('/api/v1/system/queue/A1B2C3D4E5').set({ Authorization: `Bearer ${key}` }).expect(403);
    const { a, csrf } = await login(s.app);
    await a.delete('/api/v1/system/queue/ALL').set('X-CSRF-Token', csrf).expect(400);
    await a.delete('/api/v1/system/queue/A1B2C3D4E5').set('X-CSRF-Token', csrf).expect(204);
    expect(agent.calls).toContainEqual({ action: 'queue-delete', id: 'A1B2C3D4E5' });
  });

  it('bannissements fail2ban : liste et levée', async () => {
    const agent = new ScriptedAgent({ bans: { ok: true, data: { bans: { dovecot: ['192.0.2.7'], 'postfix-sasl': [] } } } });
    const s = await setup({ agent });
    const { a, csrf } = await login(s.app);
    expect((await a.get('/api/v1/system/bans').expect(200)).body).toEqual({ dovecot: ['192.0.2.7'], 'postfix-sasl': [] });
    await a.delete('/api/v1/system/bans/dovecot/192.0.2.7').set('X-CSRF-Token', csrf).expect(204);
    await a.delete('/api/v1/system/bans/sshd/192.0.2.7').set('X-CSRF-Token', csrf).expect(400);
  });

  it('listes noires : signale une IP listée et une requête refusée', async () => {
    const s = await setup();
    const ctx: Ctx = { db: s.db, cfg: s.cfg, box: s.box, agent: s.agent, lookup: async (t) => (t === 'A' ? ['192.0.2.10'] : []) };
    const res = await checkBlacklists(ctx, async (name) => {
      if (name === '10.2.0.192.zen.spamhaus.org') return ['127.255.255.254'];
      if (name === '10.2.0.192.bl.spamcop.net') return ['127.0.0.2'];
      return [];
    });
    expect(res.find((x) => x.list === 'zen.spamhaus.org')?.status).toBe('unknown');
    expect(res.find((x) => x.list === 'bl.spamcop.net')?.status).toBe('listed');
    expect(res.find((x) => x.list === 'psbl.surriel.com')?.status).toBe('clean');
  });

  it('statistiques Rspamd', async () => {
    const fetchImpl = (async (url: string) =>
      String(url) === 'http://127.0.0.1:11334/stat'
        ? new Response(JSON.stringify({ scanned: 42, actions: { reject: 3, 'no action': 39 }, learned: 1 }))
        : new Response('{}', { status: 404 })) as typeof fetch;
    const s = await setup({ fetchImpl });
    const { a } = await login(s.app);
    expect((await a.get('/api/v1/system/spam').expect(200)).body).toEqual({ scanned: 42, actions: { reject: 3, 'no action': 39 }, learned: 1 });
  });
});

describe('sauvegarde chiffrée', () => {
  const content = { version: 1 as const, createdAt: 1, hostname: 'mail.example.org', secretKey: 'k'.repeat(44), db: 'AAAA' };

  it('se déchiffre avec la bonne phrase de passe seulement', () => {
    const f = encryptBackup(content, 'une longue phrase de passe');
    expect(f.subarray(0, 8).toString()).toBe('MEELUBK1');
    expect(f.toString('latin1')).not.toContain('kkkk');
    expect(decryptBackup(f, 'une longue phrase de passe')).toEqual(content);
    expect(() => decryptBackup(f, 'mauvaise phrase de passe')).toThrow(/incorrecte/);
    const tampered = Buffer.from(f);
    tampered[tampered.length - 1]! ^= 1;
    expect(() => decryptBackup(tampered, 'une longue phrase de passe')).toThrow();
  });

  it('téléchargement : contient la base et la clé, restaurables', async () => {
    const s = await setup();
    const keyPath = join(s.dir, 'secret.key');
    writeFileSync(keyPath, 'c2VjcmV0LWtleS1mb3ItdGVzdHMtMzItYnl0ZXMtISE=\n');
    const app = createApp({ db: s.db, cfg: { ...s.cfg, secretKeyPath: keyPath }, box: s.box, agent: s.agent, lookup: async () => [], loginRateLimit: 1000 });
    const { a, csrf } = await login(app);
    await a.post('/api/v1/system/backup').set('X-CSRF-Token', csrf).send({ passphrase: 'court' }).expect(400);
    const r = await a
      .post('/api/v1/system/backup')
      .set('X-CSRF-Token', csrf)
      .send({ passphrase: 'une longue phrase de passe' })
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const back = decryptBackup(r.body as Buffer, 'une longue phrase de passe');
    expect(back.secretKey).toBe('c2VjcmV0LWtleS1mb3ItdGVzdHMtMzItYnl0ZXMtISE=');
    const db2 = new (await import('better-sqlite3')).default(Buffer.from(back.db, 'base64'));
    expect(db2.prepare('SELECT username FROM admins').get()).toEqual({ username: 'admin' });
  });
});
