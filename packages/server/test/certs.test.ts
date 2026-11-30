import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup, login } from './helpers.js';
import { FakeAgent, type AgentRequest } from '../src/agentClient.js';
import { createHttpApp, type Ctx } from '../src/app.js';
import { renewalReason, readCertInfo, type AcmeFactory, type CertPlan } from '../src/services/certs.js';
import { Cloudflare } from '../src/dns/cloudflare.js';
import { setSetting } from '../src/settings.js';
import { now } from '../src/db/index.js';

const dir = mkdtempSync(join(tmpdir(), 'meelu-acme-'));
const ssl = (...args: string[]) => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'ignore'] });

// Fake CA whose issuer looks like Let's Encrypt, and an "internal" CA like the installer's.
ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '30', '-subj', "/O=Let's Encrypt/CN=R99",
  '-keyout', join(dir, 'ca.key'), '-out', join(dir, 'ca.pem'));
ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '30', '-subj', '/CN=Meelu CA interne (mail.example.org)',
  '-addext', 'subjectAltName=DNS:mail.example.org', '-keyout', join(dir, 'internal.key'), '-out', join(dir, 'internal.pem'));

function signCsr(csr: Buffer | string): string {
  const n = Math.random().toString(36).slice(2);
  writeFileSync(join(dir, `${n}.csr`), csr);
  ssl('x509', '-req', '-in', join(dir, `${n}.csr`), '-CA', join(dir, 'ca.pem'), '-CAkey', join(dir, 'ca.key'), '-days', '90',
    '-copy_extensions', 'copy', '-out', join(dir, `${n}.pem`));
  return readFileSync(join(dir, `${n}.pem`), 'utf8') + '\n' + readFileSync(join(dir, 'ca.pem'), 'utf8');
}

interface CaLog {
  names: string[];
  completed: { type: string; token: string; answer?: string }[];
}

function fakeCa(opts: { onHttp?: (token: string) => Promise<string>; fail?: boolean } = {}): { factory: AcmeFactory; log: CaLog } {
  const log: CaLog = { names: [], completed: [] };
  let csr: Buffer | string = '';
  const factory: AcmeFactory = () => ({
    createAccount: async () => ({}),
    getAccountUrl: () => 'https://ca.test/acct/1',
    createOrder: async ({ identifiers }) => {
      log.names = identifiers.map((i) => i.value);
      return { status: 'pending', identifiers, authorizations: [], finalize: '', url: 'https://ca.test/order/1' } as never;
    },
    getAuthorizations: async (order) =>
      order.identifiers.map((i) => ({
        identifier: i,
        status: 'pending',
        url: '',
        expires: '',
        challenges: [
          { type: 'http-01', token: `http_${i.value.replace(/\W/g, '_')}_0123456789`, url: '', status: 'pending' },
          { type: 'dns-01', token: `dns_${i.value.replace(/\W/g, '_')}`, url: '', status: 'pending' },
        ],
      })) as never,
    getChallengeKeyAuthorization: async (ch) => (ch.type === 'dns-01' ? `digest-${ch.token}` : `${ch.token}.thumbprint`),
    completeChallenge: async (ch) => {
      if (opts.fail) throw new Error('Invalid response from http://mail.example.org/.well-known/acme-challenge/x: 404');
      log.completed.push({ type: ch.type, token: ch.token, answer: ch.type === 'http-01' ? await opts.onHttp?.(ch.token) : undefined });
      return ch;
    },
    waitForValidStatus: async (x) => x,
    finalizeOrder: async (order, c) => {
      csr = c;
      return order;
    },
    getCertificate: async () => signCsr(csr),
  });
  return { factory, log };
}

/** Agent that writes the certificate where the server reads it, like the real one. */
class CertAgent extends FakeAgent {
  constructor(private readonly certPath: string) {
    super();
  }
  override async call(req: AgentRequest) {
    if (req.action === 'install-cert') writeFileSync(this.certPath, req.fullchain);
    return super.call(req);
  }
}

async function prodSetup(opts: { lookup?: Ctx['lookup']; fetchImpl?: typeof fetch; ca?: ReturnType<typeof fakeCa>; mode?: 'prod' | 'local'; http?: boolean } = {}) {
  const tlsDir = mkdtempSync(join(tmpdir(), 'meelu-tls-'));
  const certPath = join(tlsDir, 'fullchain.pem');
  writeFileSync(certPath, readFileSync(join(dir, 'internal.pem')));
  const ca = opts.ca ?? fakeCa();
  const s = await setup({
    cfg: { mode: opts.mode ?? 'prod', tlsCertPath: certPath, tlsKeyPath: join(tlsDir, 'privkey.pem'), ...(opts.http === false ? {} : { acmeHttpPort: 80 }) },
    lookup: opts.lookup,
    fetchImpl: opts.fetchImpl,
    acme: ca.factory,
    agent: new CertAgent(certPath),
  });
  s.db.prepare("INSERT INTO domains (name, created_at) VALUES ('example.org', ?)").run(now());
  return { ...s, ca, certPath };
}

describe('certificats Let’s Encrypt', () => {
  it('HTTP-01 : remplace le certificat provisoire, couvre mta-sts et passe MTA-STS en enforce', async () => {
    let s!: Awaited<ReturnType<typeof prodSetup>>;
    const ca = fakeCa({ onHttp: async (token) => (await request(createHttpApp({ ...ctxOf(s) }, 443)).get(`/.well-known/acme-challenge/${token}`)).text });
    s = await prodSetup({ ca, lookup: async (type, name) => (type === 'CNAME' && name === 'mta-sts.example.org' ? ['mail.example.org.'] : []) });
    const { a, csrf } = await login(s.app);

    const before = await a.get('/api/v1/certificates').expect(200);
    expect(before.body.current.source).toBe('internal');
    expect(before.body.plan.names).toEqual([
      { name: 'mail.example.org', method: 'http-01' },
      { name: 'mta-sts.example.org', method: 'http-01' },
    ]);
    expect(before.body.renewal).toMatch(/provisoire/);

    const r = await a.post('/api/v1/certificates/renew').set('X-CSRF-Token', csrf).expect(200);
    expect(r.body.action).toBe('issued');
    expect(ca.log.names).toEqual(['mail.example.org', 'mta-sts.example.org']);
    // The port 80 listener answered each challenge with its key authorization.
    expect(ca.log.completed.map((c) => c.answer)).toEqual(ca.log.completed.map((c) => `${c.token}.thumbprint`));
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM acme_challenges').get()).toEqual({ n: 0 });

    const install = s.agent.calls.find((c) => c.action === 'install-cert') as Extract<AgentRequest, { action: 'install-cert' }>;
    expect(install.host).toBe('mail.example.org');
    expect(install.key).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    expect(s.agent.calls.filter((c) => c.action === 'reload').map((c) => (c as { service: string }).service)).toEqual(['postfix', 'dovecot']);

    const after = await a.get('/api/v1/certificates').expect(200);
    expect(after.body.current.source).toBe('acme');
    expect(after.body.current.names).toEqual(['mail.example.org', 'mta-sts.example.org']);
    expect(after.body.renewal).toBeNull();
    expect(after.body.history).toHaveLength(1);
    expect(JSON.stringify(after.body)).not.toContain('PRIVATE KEY');
    expect((await request(s.app).get('/.well-known/mta-sts.txt')).text).toContain('mode: enforce');
  });

  it('DNS-01 par Cloudflare en mode local : TXT créé puis supprimé', async () => {
    const created: { name: string; content: string }[] = [];
    const deleted: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
      if (u.includes('/zones?')) return ok([{ id: 'z1', name: 'example.org', status: 'active' }]);
      if (init?.method === 'POST') {
        const b = JSON.parse(String(init.body));
        created.push(b);
        return ok({ id: `rec${created.length}`, ttl: 60, ...b });
      }
      if (init?.method === 'DELETE') {
        deleted.push(u.split('/').pop()!);
        return ok({});
      }
      return ok([]);
    });
    const lookup: Ctx['lookup'] = async (type, name) => created.filter((c) => type === 'TXT' && c.name === name).map((c) => c.content);
    const s = await prodSetup({ mode: 'local', http: false, fetchImpl, lookup });
    s.db.prepare("INSERT INTO dns_providers (kind, token, created_at) VALUES ('cloudflare', ?, ?)").run(s.box.seal('x'.repeat(40)), now());
    const { a, csrf } = await login(s.app);

    const r = await a.post('/api/v1/certificates/renew').set('X-CSRF-Token', csrf).expect(200);
    expect(r.body.action).toBe('issued');
    expect(created.map((c) => c.name)).toEqual(['_acme-challenge.mail.example.org', '_acme-challenge.mta-sts.example.org']);
    expect(created[0]!.content).toBe('digest-dns_mail_example_org');
    expect(deleted).toEqual(['rec1', 'rec2']);
    // Local mode: MTA-STS stays in testing.
    expect((await request(s.app).get('/.well-known/mta-sts.txt')).text).toContain('mode: testing');
  });

  it('en mode local sans Cloudflare, garde le certificat interne', async () => {
    const s = await prodSetup({ mode: 'local', http: false });
    const { a } = await login(s.app);
    const r = await a.get('/api/v1/certificates').expect(200);
    expect(r.body.plan.enabled).toBe(false);
    expect(r.body.plan.blocked).toMatch(/Cloudflare/);
    expect(r.body.renewal).toBeNull();
  });

  it('un échec est noté et espace les tentatives', async () => {
    const s = await prodSetup({ ca: fakeCa({ fail: true }) });
    const { a, csrf } = await login(s.app);
    const r = await a.post('/api/v1/certificates/renew').set('X-CSRF-Token', csrf).expect(502);
    expect(r.body.error).toMatch(/404/);
    const st = (await a.get('/api/v1/certificates')).body.state;
    expect(st.failures).toBe(1);
    expect(st.nextAttempt - st.lastAttempt).toBe(3600);
    expect(s.agent.calls.some((c) => c.action === 'install-cert')).toBe(false);
  });

  it('réglages réservés aux administrateurs, adresse validée', async () => {
    const s = await prodSetup();
    const { a, csrf } = await login(s.app);
    await a.put('/api/v1/certificates/settings').set('X-CSRF-Token', csrf).send({ acme: 'auto', challenge: 'dns-01', staging: true, email: 'pas une adresse' }).expect(400);
    const r = await a.put('/api/v1/certificates/settings').set('X-CSRF-Token', csrf).send({ acme: 'off', challenge: 'auto', staging: true, email: '' }).expect(200);
    expect(r.body).toEqual({ acme: 'off', challenge: 'auto', staging: true, email: null });
    expect((await a.get('/api/v1/certificates')).body.plan.enabled).toBe(false);
  });
});

describe('renouvellement', () => {
  const plan: CertPlan = { enabled: true, names: [{ name: 'mail.example.org', method: 'http-01' }, { name: 'mta-sts.example.org', method: 'http-01' }] };
  const settings = { acme: 'auto' as const, challenge: 'auto' as const, staging: false, email: null };
  const cert = (days: number, names = ['mail.example.org', 'mta-sts.example.org']) => ({
    names,
    issuer: "O=Let's Encrypt, CN=R99",
    source: 'acme' as const,
    notBefore: 0,
    notAfter: 1_000_000 + days * 86400,
    fingerprint: '',
  });

  it('30 jours avant l’expiration, ou quand un domaine s’ajoute', () => {
    expect(renewalReason(cert(45), plan, settings, 1_000_000)).toBeNull();
    expect(renewalReason(cert(29), plan, settings, 1_000_000)).toBe('expire dans 29 jour(s)');
    expect(renewalReason(cert(60, ['mail.example.org']), plan, settings, 1_000_000)).toMatch(/mta-sts.example.org/);
    expect(renewalReason(null, plan, settings)).toBe('aucun certificat installé');
    expect(renewalReason(cert(5), { ...plan, enabled: false }, settings, 1_000_000)).toBeNull();
  });

  it('reconnaît la CA interne de l’installeur', () => {
    expect(readCertInfo(readFileSync(join(dir, 'internal.pem'), 'utf8')).source).toBe('internal');
  });
});

describe('port 80', () => {
  it('redirige vers HTTPS et ne sert que les validations', async () => {
    const s = await setup({ cfg: { hostname: 'mail.example.org' } });
    const app = createHttpApp({ db: s.db, cfg: s.cfg, box: s.box, agent: s.agent, lookup: async () => [] }, 443);
    const r = await request(app).get('/api/v1/domains?x=1').expect(301);
    expect(r.headers.location).toBe('https://mail.example.org/api/v1/domains?x=1');
    await request(app).get('/.well-known/acme-challenge/inconnu_0123456789abcdef').expect(404);
    s.db.prepare('INSERT INTO acme_challenges VALUES (?, ?, ?)').run('tok_0123456789abcdef', 'tok.thumb', now() + 60);
    expect((await request(app).get('/.well-known/acme-challenge/tok_0123456789abcdef').expect(200)).text).toBe('tok.thumb');
  });

  it('Cloudflare : seuls les TXT de validation de Meelu peuvent être supprimés', async () => {
    const cf = new Cloudflare('t', vi.fn() as never);
    await expect(cf.deleteAcmeChallenge('z', { id: '1', type: 'MX', name: 'example.org', content: '', ttl: 1 })).rejects.toThrow(/refusée/);
    await expect(cf.deleteAcmeChallenge('z', { id: '1', type: 'TXT', name: '_acme-challenge.x.org', content: '', ttl: 1, comment: 'autre' })).rejects.toThrow(/refusée/);
  });
});

function ctxOf(s: { db: Ctx['db']; cfg: Ctx['cfg']; box: Ctx['box']; agent: Ctx['agent'] }): Ctx {
  return { db: s.db, cfg: s.cfg, box: s.box, agent: s.agent, lookup: async () => [] };
}
