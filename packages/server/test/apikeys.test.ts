import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { setup, login } from './helpers.js';
import { ipAllowed } from '../src/auth/apikeys.js';

describe('clés API', () => {
  it('limite une clé à ses portées et ne la montre qu’une fois', async () => {
    const { app, db } = await setup();
    const { a, csrf } = await login(app);
    await a.post('/api/v1/domains').set('x-csrf-token', csrf).send({ name: 'example.org' }).expect(201);
    const r = await a
      .post('/api/v1/api-keys')
      .set('x-csrf-token', csrf)
      .send({ name: 'CRM', scopes: ['mailboxes:write', 'mailboxes:read'] })
      .expect(201);
    const key = r.body.key as string;
    expect(key).toMatch(/^mlk_[A-Za-z0-9]{8}_/);
    expect(JSON.stringify(db.prepare('SELECT * FROM api_keys').all())).not.toContain(key.slice(13)); // secret after "mlk_<8>_" (it may itself contain "_")

    const auth = { Authorization: `Bearer ${key}` };
    await request(app).post('/api/v1/mailboxes').set(auth).send({ address: 'lea@example.org', password: 'long enough password' }).expect(201);
    await request(app).get('/api/v1/domains').set(auth).expect(403); // pas de domains:read
    await request(app).get('/api/v1/api-keys').set(auth).expect(403); // jamais avec une clé
    await request(app).get('/api/v1/mailboxes').set({ Authorization: 'Bearer mlk_badbadba_' + 'x'.repeat(43) }).expect(401);

    const list = await a.get('/api/v1/api-keys').expect(200);
    await a.delete(`/api/v1/api-keys/${list.body.keys[0].id}`).set('x-csrf-token', csrf).expect(204);
    await request(app).get('/api/v1/mailboxes').set(auth).expect(401);
  });

  it('respecte la liste d’IP autorisées', () => {
    expect(ipAllowed('203.0.113.7', [])).toBe(true);
    expect(ipAllowed('203.0.113.7', ['203.0.113.0/24'])).toBe(true);
    expect(ipAllowed('::ffff:203.0.113.7', ['203.0.113.0/24'])).toBe(true);
    expect(ipAllowed('198.51.100.1', ['203.0.113.0/24'])).toBe(false);
    expect(ipAllowed('2001:db8::1', ['2001:db8::/32'])).toBe(true);
    expect(ipAllowed('2001:db8::1', ['203.0.113.7'])).toBe(false);
    expect(ipAllowed(undefined, ['203.0.113.7'])).toBe(false);
  });
});
