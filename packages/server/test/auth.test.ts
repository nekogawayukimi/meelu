import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { setup, login, ADMIN } from './helpers.js';
import { currentTotp } from '../src/auth/totp.js';
import { issueSetupToken } from '../src/routes/auth.js';

describe('authentification admin', () => {
  it('refuse un mauvais mot de passe et verrouille après 5 échecs', async () => {
    const { app } = await setup();
    for (let i = 0; i < 5; i++) {
      await request(app).post('/api/v1/auth/login').send({ ...ADMIN, password: 'nope' }).expect(401);
    }
    // Même le bon mot de passe est refusé pendant le verrouillage.
    await request(app).post('/api/v1/auth/login').send(ADMIN).expect(401);
  });

  it('ouvre une session avec cookie HttpOnly et exige le jeton CSRF', async () => {
    const { app } = await setup();
    const r = await request(app).post('/api/v1/auth/login').send(ADMIN).expect(200);
    expect(r.headers['set-cookie']?.[0]).toMatch(/HttpOnly/);
    expect(r.headers['set-cookie']?.[0]).toMatch(/SameSite=Strict/);
    const { a, csrf } = await login(app);
    await a.post('/api/v1/domains').send({ name: 'example.org' }).expect(403);
    await a.post('/api/v1/domains').set('x-csrf-token', csrf).send({ name: 'example.org' }).expect(201);
  });

  it('demande le code TOTP une fois activé', async () => {
    const { app } = await setup();
    const { a, csrf } = await login(app);
    const s = await a.post('/api/v1/auth/totp/setup').set('x-csrf-token', csrf).expect(200);
    await a.post('/api/v1/auth/totp/enable').set('x-csrf-token', csrf).send({ code: '000000' }).expect(400);
    await a.post('/api/v1/auth/totp/enable').set('x-csrf-token', csrf).send({ code: currentTotp(s.body.secret) }).expect(200);

    const b = request.agent(app);
    const r = await b.post('/api/v1/auth/login').send(ADMIN).expect(200);
    expect(r.body.totpRequired).toBe(true);
    await b.get('/api/v1/domains').expect(401); // étape TOTP : pas encore d'accès
    await b.post('/api/v1/auth/totp').send({ code: '123456' }).expect(401);
    await b.post('/api/v1/auth/totp').send({ code: currentTotp(s.body.secret) }).expect(200);
    await b.get('/api/v1/domains').expect(200);
  });

  it('crée le premier admin avec le lien à usage unique', async () => {
    const { app, db } = await setup();
    db.prepare('DELETE FROM admins').run();
    const token = issueSetupToken(db);
    await request(app).post('/api/v1/setup').send({ token: 'x'.repeat(40), username: 'root2', password: 'a very long password' }).expect(403);
    await request(app).post('/api/v1/setup').send({ token, username: 'yuki', password: 'a very long password' }).expect(201);
    await request(app).post('/api/v1/setup').send({ token, username: 'other', password: 'a very long password' }).expect(403);
    expect((await request(app).get('/api/v1/setup')).body.needed).toBe(false);
  });

  it('applique la liste d’IP admin en mode production', async () => {
    const { app, db } = await setup({ cfg: { mode: 'prod' } });
    db.prepare("INSERT INTO settings (key, value) VALUES ('admin_ips', '[\"203.0.113.0/24\"]')").run();
    const { a } = await login(app);
    await a.get('/api/v1/domains').expect(403);
  });
});
