import { describe, it, expect, vi } from 'vitest';
import { expectedRecords, compare } from '../src/dns/records.js';
import { planChanges, type CfRecord } from '../src/dns/cloudflare.js';
import type { DkimKey } from '../src/services/dkim.js';
import { setup, login } from './helpers.js';

const dkim: DkimKey[] = [
  { id: 1, domainId: 1, selector: 'm2026a', algorithm: 'ed25519', publicKey: 'AAA=', status: 'active', createdAt: 0 },
  { id: 2, domainId: 1, selector: 'm2026ra', algorithm: 'rsa', publicKey: 'BBB=', status: 'active', createdAt: 0 },
  { id: 3, domainId: 1, selector: 'm2025a', algorithm: 'ed25519', publicKey: 'OLD=', status: 'retired', createdAt: 0 },
];
const policy = { hostname: 'mail.example.org', dmarcPolicy: 'quarantine' as const, mtaStsId: '1' };

describe('enregistrements DNS attendus', () => {
  const exp = expectedRecords('example.org', dkim, policy);

  it('produit MX, SPF, DKIM actifs, DMARC, MTA-STS, TLS-RPT', () => {
    expect(exp.find((e) => e.type === 'MX')?.value).toBe('10 mail.example.org');
    expect(exp.filter((e) => e.purpose === 'dkim').map((e) => e.name)).toEqual(['m2026a._domainkey.example.org', 'm2026ra._domainkey.example.org']);
    expect(exp.find((e) => e.purpose === 'dmarc')?.value).toContain('p=quarantine');
  });

  it('compare en tolérant guillemets et TXT découpés', () => {
    const spf = exp.find((e) => e.purpose === 'spf')!;
    expect(compare(spf, ['"v=spf1 mx -all"', 'google-site-verification=abc']).status).toBe('ok');
    expect(compare(spf, ['v=spf1 include:_spf.google.com ~all']).status).toBe('different');
    expect(compare(spf, ['v=spf1 mx -all', 'v=spf1 a -all']).status).toBe('conflict');
    expect(compare(spf, []).status).toBe('missing');
    const mx = exp.find((e) => e.type === 'MX')!;
    expect(compare(mx, ['10 MAIL.example.org.']).status).toBe('ok');
  });
});

describe('plan Cloudflare', () => {
  const exp = expectedRecords('example.org', dkim, policy);
  const rec = (p: Partial<CfRecord>): CfRecord => ({ id: Math.random().toString(36).slice(2), ttl: 1, type: 'TXT', name: 'example.org', content: '', ...p });

  it('crée ce qui manque, met à jour la politique existante, ne touche pas au reste', () => {
    const existing = [
      rec({ id: 'spf', content: 'v=spf1 include:old ~all' }),
      rec({ id: 'gsv', content: 'google-site-verification=abc' }),
      rec({ id: 'www', type: 'A', name: 'www.example.org', content: '203.0.113.9' }),
      rec({ id: 'mx', type: 'MX', content: 'mail.example.org', priority: 10 }),
    ];
    const { changes, conflicts } = planChanges(exp, existing);
    expect(conflicts).toEqual([]);
    expect(changes.find((c) => c.purpose === 'spf')).toMatchObject({ action: 'update', recordId: 'spf' });
    expect(changes.some((c) => c.recordId === 'gsv' || c.recordId === 'www' || c.recordId === 'mx')).toBe(false);
    expect(changes.filter((c) => c.purpose === 'dkim' && c.action === 'create')).toHaveLength(2);
    expect(changes.every((c) => c.body.comment === 'meelu')).toBe(true);
  });

  it('signale les conflits sans rien changer', () => {
    const existing = [rec({ content: 'v=spf1 a -all' }), rec({ content: 'v=spf1 mx -all' })];
    const { changes, conflicts } = planChanges(exp, existing);
    expect(conflicts.map((c) => c.purpose)).toEqual(['spf']);
    expect(changes.some((c) => c.purpose === 'spf')).toBe(false);
  });
});

describe('connexion Cloudflare via l’API', () => {
  it('vérifie le jeton, le stocke chiffré et applique les DNS', async () => {
    const calls: { method: string; url: string; body?: string }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      calls.push({ method: init?.method ?? 'GET', url: u, body: init?.body as string | undefined });
      const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
      if (u.endsWith('/user/tokens/verify')) return ok({ status: 'active' });
      if (u.includes('/zones?')) return ok([{ id: 'z1', name: 'example.org', status: 'active' }]);
      if (u.includes('/dns_records?')) return ok([]);
      if (u.endsWith('/dns_records')) return ok({ id: 'new' });
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const { app, db } = await setup({ fetchImpl });
    const { a, csrf } = await login(app);
    const h = { 'x-csrf-token': csrf };
    await a.post('/api/v1/domains').set(h).send({ name: 'example.org' }).expect(201);
    await a.put('/api/v1/dns-provider').set(h).send({ token: 'cf_token_abcdefghijklmnop' }).expect(200);
    const stored = db.prepare('SELECT token FROM dns_providers').get() as { token: string };
    expect(stored.token).not.toContain('cf_token');

    const plan = await a.get('/api/v1/domains/example.org/dns/cloudflare/plan').expect(200);
    expect(plan.body.zone.id).toBe('z1');
    expect(plan.body.changes.length).toBeGreaterThan(5);
    const r = await a.post('/api/v1/domains/example.org/dns/cloudflare/apply').set(h).expect(200);
    expect(r.body.applied).toBe(plan.body.changes.length);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(plan.body.changes.length);
    expect(calls.every((c) => c.method !== 'DELETE')).toBe(true);
  });
});
