import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { setup, login } from './helpers.js';
import { createApiKey } from '../src/auth/apikeys.js';
import { now } from '../src/db/index.js';
import { mailmanConfig } from '../src/services/lists.js';

/** In-memory Mailman 3 Core REST API, enough for what Meelu calls. */
function fakeMailman() {
  const domains = new Set<string>();
  const lists = new Map<string, { config: Record<string, unknown>; members: { member_id: string; email: string; display_name?: string; role: string }[] }>();
  const held = new Map<string, { request_id: number; sender: string; subject: string; reason: string }[]>();
  const calls: string[] = [];
  let seq = 0;
  const json = (status: number, body?: unknown) => new Response(body === undefined || status === 204 ? null : JSON.stringify(body), { status });

  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    if (!u.href.startsWith('http://127.0.0.1:8001/3.1/')) return json(500, { description: 'wrong host' });
    if (init?.headers && (init.headers as Record<string, string>).Authorization !== `Basic ${Buffer.from('meelu:secret').toString('base64')}`) return json(401, { title: 'Unauthorized' });
    const path = u.pathname.replace('/3.1', '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push(`${method} ${path}`);
    let m: RegExpMatchArray | null;
    if (method === 'POST' && path === '/domains') {
      if (domains.has(body.mail_host)) return json(400, { description: 'Duplicate email host' });
      domains.add(body.mail_host);
      return json(201);
    }
    if (method === 'POST' && path === '/lists') {
      const id = body.fqdn_listname.replace('@', '.');
      if (lists.has(id)) return json(400, { description: 'Mailing list exists' });
      lists.set(id, { config: { subscription_policy: 'confirm' }, members: [] });
      return json(201);
    }
    if ((m = path.match(/^\/lists\/([^/]+)$/))) {
      const l = lists.get(m[1]!);
      if (!l) return json(404, { title: '404 Not Found' });
      if (method === 'DELETE') return lists.delete(m[1]!), json(204);
      return json(200, { member_count: l.members.filter((x) => x.role === 'member').length, display_name: l.config.display_name });
    }
    if ((m = path.match(/^\/lists\/([^/]+)\/config$/))) {
      const l = lists.get(m[1]!)!;
      if (method === 'PATCH') return Object.assign(l.config, body), json(204);
      return json(200, l.config);
    }
    if ((m = path.match(/^\/lists\/([^/]+)\/roster\/(\w+)$/))) {
      const e = lists.get(m[1]!)!.members.filter((x) => x.role === m![2]);
      return json(200, { entries: e, total_size: e.length });
    }
    if (method === 'POST' && path === '/members') {
      const l = lists.get(body.list_id)!;
      if (l.members.some((x) => x.email === body.subscriber && x.role === body.role)) return json(409, { description: 'Member already subscribed' });
      if (!body.pre_confirmed) return json(202, { token: 'abcdef0123456789', token_owner: 'subscriber' });
      l.members.push({ member_id: String(++seq), email: body.subscriber, display_name: body.display_name, role: body.role });
      return json(201);
    }
    if ((m = path.match(/^\/lists\/([^/]+)\/(member|owner|moderator)\/(.+)$/))) {
      const x = lists.get(m[1]!)!.members.find((y) => y.role === m![2] && y.email === decodeURIComponent(m![3]!));
      return x ? json(200, x) : json(404, {});
    }
    if (method === 'DELETE' && (m = path.match(/^\/members\/(\d+)$/))) {
      for (const l of lists.values()) l.members = l.members.filter((x) => x.member_id !== m![1]);
      return json(204);
    }
    if ((m = path.match(/^\/lists\/([^/]+)\/held$/))) return json(200, { entries: held.get(m[1]!) ?? [], total_size: 0 });
    if ((m = path.match(/^\/lists\/([^/]+)\/held\/(\d+)$/))) {
      held.set(m[1]!, (held.get(m[1]!) ?? []).filter((h) => h.request_id !== Number(m![2])));
      calls.push(`moderate ${body.action}`);
      return json(204);
    }
    return json(404, { title: `unhandled ${method} ${path}` });
  };
  return { fetchImpl: fetchImpl as typeof fetch, lists, held, calls, domains };
}

async function listSetup() {
  const mm = fakeMailman();
  const s = await setup({ cfg: { mailman: { url: 'http://127.0.0.1:8001/3.1', user: 'meelu', password: 'secret' } }, fetchImpl: mm.fetchImpl });
  s.db.prepare("INSERT INTO domains (name, created_at) VALUES ('example.org', ?)").run(now());
  const { a, csrf } = await login(s.app);
  return { ...s, mm, a, csrf };
}

describe('listes de diffusion', () => {
  it('crée une liste dans Mailman et route ses adresses vers Mailman', async () => {
    const { a, csrf, db, mm } = await listSetup();
    const r = await a
      .post('/api/v1/lists')
      .set('X-CSRF-Token', csrf)
      .send({ address: 'equipe@example.org', name: 'Équipe', owners: ['lea@example.org'] });
    expect(r.body.message ?? '').toBe('');
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ address: 'equipe@example.org', kind: 'discussion', subscriptionPolicy: 'confirm', members: 0 });
    expect(mm.domains.has('example.org')).toBe(true);
    const cfg = mm.lists.get('equipe.example.org')!.config;
    expect(cfg).toMatchObject({ dmarc_mitigate_action: 'munge_from', archive_policy: 'never', subject_prefix: '[Équipe] ' });
    expect(mm.lists.get('equipe.example.org')!.members).toMatchObject([{ email: 'lea@example.org', role: 'owner' }]);

    // Postfix lookups (mail_list_addresses) cover the list and Mailman's service addresses.
    const addrs = (db.prepare("SELECT address FROM mail_list_addresses WHERE list = 'equipe@example.org'").all() as { address: string }[]).map((x) => x.address);
    expect(addrs).toContain('equipe@example.org');
    expect(addrs).toContain('equipe-bounces@example.org');
    expect(addrs).toContain('equipe-request@example.org');
  });

  it('refuse une adresse déjà prise, y compris par les adresses de service', async () => {
    const { a, csrf } = await listSetup();
    await a.post('/api/v1/aliases').set('X-CSRF-Token', csrf).send({ source: 'news-request@example.org', destinations: ['x@example.org'] }).expect(201);
    const r = await a.post('/api/v1/lists').set('X-CSRF-Token', csrf).send({ address: 'news@example.org', name: 'News' }).expect(409);
    expect(r.body.message).toContain('news-request@example.org');
    await a.post('/api/v1/lists').set('X-CSRF-Token', csrf).send({ address: 'news@inconnu.org', name: 'News' }).expect(400);
    // And the other way round: a mailbox cannot take a list's service address.
    await a.post('/api/v1/lists').set('X-CSRF-Token', csrf).send({ address: 'club@example.org', name: 'Club' }).expect(201);
    await a.post('/api/v1/aliases').set('X-CSRF-Token', csrf).send({ source: 'club-owner@example.org', destinations: ['x@example.org'] }).expect(409);
  });

  it('abonnés : ajout direct ou avec confirmation, retrait', async () => {
    const { a, csrf, mm } = await listSetup();
    await a.post('/api/v1/lists').set('X-CSRF-Token', csrf).send({ address: 'club@example.org', name: 'Club' }).expect(201);
    await a.post('/api/v1/lists/club@example.org/members').set('X-CSRF-Token', csrf).send({ email: 'bob@ailleurs.fr', name: 'Bob' }).expect(201);
    const p = await a.post('/api/v1/lists/club@example.org/members').set('X-CSRF-Token', csrf).send({ email: 'eve@ailleurs.fr', confirm: true }).expect(202);
    expect(p.body.pending).toBe(true);
    expect((await a.get('/api/v1/lists/club@example.org/members')).body).toEqual([{ email: 'bob@ailleurs.fr', name: 'Bob', role: 'member' }]);
    await a.delete('/api/v1/lists/club@example.org/members/bob@ailleurs.fr').set('X-CSRF-Token', csrf).expect(204);
    await a.delete('/api/v1/lists/club@example.org/members/bob@ailleurs.fr').set('X-CSRF-Token', csrf).expect(404);
    expect(mm.lists.get('club.example.org')!.members).toEqual([]);
  });

  it('liste d’annonce : tout est retenu sauf les expéditeurs autorisés ; modération', async () => {
    const { a, csrf, mm } = await listSetup();
    await a
      .post('/api/v1/lists')
      .set('X-CSRF-Token', csrf)
      .send({ address: 'infos@example.org', name: 'Infos', kind: 'announce', allowedSenders: ['com@example.org'] })
      .expect(201);
    expect(mm.lists.get('infos.example.org')!.config).toMatchObject({ default_member_action: 'hold', accept_these_nonmembers: ['com@example.org'], subject_prefix: '' });
    mm.held.set('infos.example.org', [{ request_id: 7, sender: 'x@y.fr', subject: 'Hello', reason: 'Message has implicit destination' }]);
    expect((await a.get('/api/v1/lists/infos@example.org/held')).body).toEqual([{ id: 7, sender: 'x@y.fr', subject: 'Hello', reason: 'Message has implicit destination', date: null }]);
    await a.post('/api/v1/lists/infos@example.org/held/7').set('X-CSRF-Token', csrf).send({ action: 'discard' }).expect(204);
    expect(mm.calls).toContain('moderate discard');

    const u = await a.patch('/api/v1/lists/infos@example.org').set('X-CSRF-Token', csrf).send({ kind: 'discussion', replyToList: true }).expect(200);
    expect(u.body).toMatchObject({ kind: 'discussion', replyToList: true, allowedSenders: ['com@example.org'] });
  });

  it('suppression : dans Mailman puis dans Meelu ; le domaine est protégé tant qu’il a des listes', async () => {
    const { a, csrf, mm, db } = await listSetup();
    await a.post('/api/v1/lists').set('X-CSRF-Token', csrf).send({ address: 'club@example.org', name: 'Club' }).expect(201);
    await a.delete('/api/v1/domains/example.org').set('X-CSRF-Token', csrf).expect(409);
    await a.delete('/api/v1/lists/club@example.org').set('X-CSRF-Token', csrf).expect(204);
    expect(mm.lists.size).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM mail_list_addresses').get()).toEqual({ n: 0 });
  });

  it('clé API : portées lists:read et lists:write', async () => {
    const { app, db } = await listSetup();
    const { key } = createApiKey(db, { name: 'site', scopes: ['lists:read'], allowedIps: [], expiresAt: null });
    const auth = { Authorization: `Bearer ${key}` };
    await request(app).get('/api/v1/lists').set(auth).expect(200);
    await request(app).post('/api/v1/lists').set(auth).send({ address: 'x@example.org', name: 'X' }).expect(403);
  });

  it('sans Mailman configuré : 503 explicite', async () => {
    const s = await setup();
    const { a } = await login(s.app);
    s.db.prepare("INSERT INTO domains (name, created_at) VALUES ('example.org', ?)").run(now());
    s.db.prepare("INSERT INTO lists (domain_id, local_part, address, name, kind, created_at) VALUES (1, 'x', 'x@example.org', 'X', 'discussion', 0)").run();
    const r = await a.get('/api/v1/lists').expect(503);
    expect(r.body.message).toMatch(/Mailman/);
  });

  it('configuration Mailman : DMARC, pas d’archives', () => {
    const c = mailmanConfig({ name: 'A', description: '', kind: 'discussion', subscriptionPolicy: 'open', allowedSenders: [], replyToList: false });
    expect(c).toMatchObject({ dmarc_mitigate_action: 'munge_from', archive_policy: 'never', reply_goes_to_list: 'no_munging', default_member_action: 'defer' });
  });
});
