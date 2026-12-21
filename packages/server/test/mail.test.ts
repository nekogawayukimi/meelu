import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { setup, login, ADMIN } from './helpers.js';
import { verifyPassword } from '../src/auth/passwords.js';
import { privateKeyPem, publicMatches, listDkimKeys } from '../src/services/dkim.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('domaines, boîtes et alias', () => {
  it('crée un domaine avec ses deux clés DKIM et applique la config', async () => {
    const { app, db, box, agent } = await setup();
    const { a, csrf } = await login(app);
    const r = await a.post('/api/v1/domains').set('x-csrf-token', csrf).send({ name: 'Example.ORG' }).expect(201);
    expect(r.body.name).toBe('example.org');
    const keys = listDkimKeys(db, r.body.id);
    expect(keys.map((k) => k.algorithm).sort()).toEqual(['ed25519', 'rsa']);
    for (const k of keys) expect(publicMatches(privateKeyPem(db, box, k.id), k.algorithm, k.publicKey)).toBe(true);
    expect(agent.calls.filter((c) => c.action === 'write-dkim-key')).toHaveLength(2);
    expect(agent.calls.some((c) => c.action === 'reload' && c.service === 'postfix')).toBe(true);
    await a.post('/api/v1/domains').set('x-csrf-token', csrf).send({ name: 'example.org' }).expect(409);
    await a.post('/api/v1/domains').set('x-csrf-token', csrf).send({ name: 'pas un domaine' }).expect(400);
  });

  it('gère les boîtes avec un hash Argon2id lisible par Dovecot', async () => {
    const { app, db } = await setup();
    const { a, csrf } = await login(app);
    const h = { 'x-csrf-token': csrf };
    await a.post('/api/v1/domains').set(h).send({ name: 'example.org' }).expect(201);
    await a.post('/api/v1/mailboxes').set(h).send({ address: 'lea@other.org', password: 'long enough password' }).expect(400);
    await a.post('/api/v1/mailboxes').set(h).send({ address: 'lea@example.org', password: 'court' }).expect(400);
    await a.post('/api/v1/mailboxes').set(h).send({ address: 'lea@example.org', name: 'Léa', password: 'long enough password' }).expect(201);
    const row = db.prepare("SELECT password_hash FROM mail_mailboxes WHERE address = 'lea@example.org'").get() as { password_hash: string };
    expect(row.password_hash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(row.password_hash, 'long enough password')).toBe(true);
    const p = await a.patch('/api/v1/mailboxes/lea@example.org').set(h).send({ active: false }).expect(200);
    expect(p.body.active).toBe(false);
    expect(db.prepare("SELECT 1 FROM mail_mailboxes WHERE address = 'lea@example.org'").get()).toBeUndefined();
  });

  it('gère alias, catch-all et droits d’envoi', async () => {
    const { app, db } = await setup();
    const { a, csrf } = await login(app);
    const h = { 'x-csrf-token': csrf };
    await a.post('/api/v1/domains').set(h).send({ name: 'example.org' }).expect(201);
    await a.post('/api/v1/mailboxes').set(h).send({ address: 'lea@example.org', password: 'long enough password' }).expect(201);
    await a.post('/api/v1/aliases').set(h).send({ source: 'info@example.org', destinations: ['lea@example.org'] }).expect(201);
    await a.post('/api/v1/aliases').set(h).send({ source: '@example.org', destinations: ['lea@example.org'] }).expect(201);
    await a.post('/api/v1/aliases').set(h).send({ source: 'lea@example.org', destinations: ['x@y.org'] }).expect(409);
    const logins = db.prepare("SELECT login FROM mail_sender_logins WHERE sender = 'info@example.org'").all();
    expect(logins).toEqual([{ login: 'lea@example.org' }]);
    expect(db.prepare("SELECT 1 FROM mail_sender_logins WHERE sender = '@example.org'").get()).toBeUndefined();
  });

  it('garde un journal d’audit non modifiable', async () => {
    const { app, db } = await setup();
    const { a, csrf } = await login(app);
    await a.post('/api/v1/domains').set('x-csrf-token', csrf).send({ name: 'example.org' }).expect(201);
    const log = await a.get('/api/v1/audit').expect(200);
    expect(log.body.map((l: { action: string }) => l.action)).toContain('domain.created');
    expect(() => db.prepare('DELETE FROM audit_log').run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE audit_log SET actor = 'x'").run()).toThrow(/append-only/);
  });

  it('exige le nom d’hôte pour changer de mode', async () => {
    const { app } = await setup();
    const { a, csrf } = await login(app);
    const h = { 'x-csrf-token': csrf };
    await a.patch('/api/v1/settings').set(h).send({ mode: 'prod' }).expect(400);
    const r = await a.patch('/api/v1/settings').set(h).send({ mode: 'prod', confirmHostname: 'mail.example.org' }).expect(200);
    expect(r.body.settings.mode).toBe('prod');
    expect(r.body.settings.adminIps.length).toBe(1); // l'IP courante est gardée
  });
});

describe('pare-feu géré par l’administrateur', () => {
  it('ne touche pas à nftables quand firewall = none', async () => {
    const { app, agent } = await setup();
    const { a, csrf } = await login(app);
    await a.patch('/api/v1/settings').set('x-csrf-token', csrf).send({ firewall: 'none' }).expect(200);
    agent.calls.length = 0;
    await a.post('/api/v1/system/apply').set('x-csrf-token', csrf).expect(200);
    const install = agent.calls.find((c) => c.action === 'install-config');
    expect(install && 'names' in install && install.names).not.toContain('nftables/meelu.nft');
    expect(agent.calls.some((c) => c.action === 'reload' && c.service === 'nftables')).toBe(false);
  });
});

describe('relais sortant', () => {
  it('chiffre le mot de passe du relais et ne le renvoie jamais', async () => {
    const { app, db, agent } = await setup();
    const { a, csrf } = await login(app);
    const r = await a
      .patch('/api/v1/settings')
      .set('X-CSRF-Token', csrf)
      .send({ relayHost: '[smtp.relais.fr]:587', relayUser: 'moi@relais.fr', relayPassword: 'secret-relais-123' })
      .expect(200);
    expect(r.body.settings).toMatchObject({ relayHost: '[smtp.relais.fr]:587', relayUser: 'moi@relais.fr', relayPasswordSet: true });
    expect(JSON.stringify(r.body)).not.toContain('secret-relais-123');
    const stored = (db.prepare("SELECT value FROM settings WHERE key = 'relay_password'").get() as { value: string }).value;
    expect(stored).not.toContain('secret-relais-123');
    expect(agent.calls.some((c) => c.action === 'install-config' && c.names.includes('postfix/relay-password'))).toBe(true);
    await a.patch('/api/v1/settings').set('X-CSRF-Token', csrf).send({ relayPassword: 'deux\nlignes' }).expect(400);
  });
});

describe('DNS inverse différent du nom d’hôte', () => {
  it('annonce le nom du DNS inverse en HELO, sans changer le nom d’hôte', async () => {
    const { app, cfg } = await setup();
    const { a, csrf } = await login(app);
    const r = await a.patch('/api/v1/settings').set('X-CSRF-Token', csrf).send({ heloName: 'vps-12-34.hebergeur.net' }).expect(200);
    expect(r.body.settings).toMatchObject({ hostname: 'mail.example.org', heloName: 'vps-12-34.hebergeur.net' });
    const main = readFileSync(join(cfg.stagingDir, 'postfix/main.cf'), 'utf8');
    expect(main).toContain('myhostname = mail.example.org');
    expect(main).toContain('smtp_helo_name = vps-12-34.hebergeur.net');
    await a.patch('/api/v1/settings').set('X-CSRF-Token', csrf).send({ heloName: 'pas un nom\nrelayhost=x' }).expect(400);
    const r2 = await a.patch('/api/v1/settings').set('X-CSRF-Token', csrf).send({ heloName: null }).expect(200);
    expect(r2.body.settings.heloName).toBeNull();
    expect(readFileSync(join(cfg.stagingDir, 'postfix/main.cf'), 'utf8')).not.toContain('smtp_helo_name');
  });
});

describe('bloc .env DKIM pour une application', () => {
  it('donne la clé RSA active après confirmation du mot de passe, et le journalise', async () => {
    const { app, db, box } = await setup();
    const { a, csrf } = await login(app);
    const h = { 'x-csrf-token': csrf };
    const d = await a.post('/api/v1/domains').set(h).send({ name: 'example.org' }).expect(201);
    const url = '/api/v1/domains/example.org/dkim/env';

    await a.post(url).set(h).send({ password: 'mauvais' }).expect(403);
    await a.post(url).send({ password: ADMIN.password }).expect(403); // CSRF obligatoire

    const r = await a.post(url).set(h).send({ password: ADMIN.password }).expect(200);
    expect(r.headers['cache-control']).toBe('no-store');
    const rsa = listDkimKeys(db, d.body.id).find((k) => k.algorithm === 'rsa')!;
    expect(r.body).toMatchObject({ domain: 'example.org', selector: rsa.selector, algorithm: 'rsa' });
    const env = r.body.env as string;
    expect(env).toContain(`DKIM_SELECTOR="${rsa.selector}"\nDKIM_DOMAIN="example.org"\nDKIM_PASSPHRASE=""\nDKIM_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\\n`);
    const quoted = env.match(/^DKIM_PRIVATE_KEY="(.*)"$/m)![1]!;
    expect(quoted.replace(/\\n/g, '\n').trim()).toBe(privateKeyPem(db, box, rsa.id).trim());

    const ed = await a.post(url).set(h).send({ password: ADMIN.password, algorithm: 'ed25519' }).expect(200);
    expect(ed.body.algorithm).toBe('ed25519');

    const actions = (db.prepare('SELECT action FROM audit_log').all() as { action: string }[]).map((x) => x.action);
    expect(actions.filter((x) => x === 'dkim.env_exported')).toHaveLength(2);
    expect(actions).toContain('dkim.env_export_denied');
  });

  it('refuse les clés API, même avec toutes les portées', async () => {
    const { app } = await setup();
    const { a, csrf } = await login(app);
    await a.post('/api/v1/domains').set('x-csrf-token', csrf).send({ name: 'example.org' }).expect(201);
    const k = await a.post('/api/v1/api-keys').set('x-csrf-token', csrf).send({ name: 'app', scopes: ['domains:write', 'domains:read'] }).expect(201);
    await request(app)
      .post('/api/v1/domains/example.org/dkim/env')
      .set({ Authorization: `Bearer ${k.body.key}` })
      .send({ password: ADMIN.password })
      .expect(403);
  });
});
