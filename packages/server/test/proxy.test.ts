import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { setup, login, ADMIN } from './helpers.js';
import { configFrom } from '../src/config.js';
import { generateAll } from '../src/configgen/index.js';
import { wantedNames } from '../src/services/certs.js';
import { now } from '../src/db/index.js';

const base = { hostname: 'mail.example.org', dbPath: '/var/lib/meelu/meelu.db', lanNetworks: [], sshPort: 22, dkim: [], mode: 'prod' as const };

describe('interface derrière nginx', () => {
  it('vhost : domaine de l’interface et mta-sts, certificat Meelu, validation HTTP relayée', () => {
    const f = generateAll({ ...base, proxy: { uiHostname: 'admin.example.org', mtaStsHosts: ['mta-sts.example.org'], upstreamPort: 8443, acmePort: 8080 } });
    const v = f['nginx/meelu.conf']!;
    expect(v).toContain('server_name admin.example.org mta-sts.example.org;');
    expect(v).toContain('ssl_certificate /etc/meelu/tls/mail.example.org/fullchain.pem;');
    expect(v).toContain('proxy_pass http://127.0.0.1:8080;');
    expect(v).toContain('proxy_pass http://127.0.0.1:8443;');
    // The client address is overwritten, never appended to what the client sent.
    expect(v).toContain('proxy_set_header X-Forwarded-For $remote_addr;');
    expect(generateAll(base)['nginx/meelu.conf']).toBeUndefined();
    expect(() => generateAll({ ...base, proxy: { uiHostname: 'a.org; return 200', mtaStsHosts: [], upstreamPort: 8443 } })).toThrow();
  });

  it('Meelu n’écoute alors qu’en local et fait confiance au seul proxy local', () => {
    const c = configFrom({ proxy: 'nginx', listenHost: '0.0.0.0' });
    expect(c.listenHost).toBe('127.0.0.1');
    expect(c.trustProxy).toBe('loopback');
    expect(configFrom({}).trustProxy).toBe(false);
  });

  it('la liste d’IP admin s’applique à l’adresse transmise par nginx', async () => {
    const { app, db } = await setup({ cfg: { mode: 'prod', proxy: 'nginx' } });
    db.prepare("INSERT INTO settings (key, value) VALUES ('admin_ips', '[\"203.0.113.0/24\"]')").run();
    const a = request.agent(app);
    await a.post('/api/v1/auth/login').set('X-Forwarded-For', '203.0.113.9').send(ADMIN).expect(200);
    await a.get('/api/v1/domains').set('X-Forwarded-For', '203.0.113.9').expect(200);
    await a.get('/api/v1/domains').set('X-Forwarded-For', '198.51.100.7').expect(403);
  });

  it('changer le domaine de l’interface régénère le vhost, recharge nginx et l’ajoute au certificat', async () => {
    const s = await setup({ cfg: { proxy: 'nginx', acmeHttpPort: 8080 } });
    s.db.prepare("INSERT INTO domains (name, created_at) VALUES ('example.org', ?)").run(now());
    const { a, csrf } = await login(s.app);
    const r = await a.patch('/api/v1/settings').set('X-CSRF-Token', csrf).send({ uiHostname: 'admin.example.org' }).expect(200);
    expect(r.body.settings).toMatchObject({ proxy: 'nginx', uiHostname: 'admin.example.org' });
    expect(s.agent.calls).toContainEqual({ action: 'reload', service: 'nginx' });
    expect(s.agent.calls.some((c) => c.action === 'install-config' && c.names.includes('nginx/meelu.conf'))).toBe(true);
    expect(wantedNames({ db: s.db, cfg: s.cfg, box: s.box, agent: s.agent, lookup: async () => [] })).toEqual(['mail.example.org', 'admin.example.org', 'mta-sts.example.org']);
    await a.patch('/api/v1/settings').set('X-CSRF-Token', csrf).send({ uiHostname: 'pas un domaine' }).expect(400);
  });
});
