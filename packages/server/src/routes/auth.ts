import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type { Ctx } from '../app.js';
import { now } from '../db/index.js';
import { verifyPassword, dummyHash, hashPassword } from '../auth/passwords.js';
import { createSession, deleteSession, findSession, deleteAdminSessions } from '../auth/sessions.js';
import { checkTotp, newTotpSecret, totpUri } from '../auth/totp.js';
import { SESSION_COOKIE, wrap, requireAdmin, actorOf } from '../http.js';
import { unauthorized, badRequest, forbidden } from '../errors.js';
import { audit } from '../audit.js';
import { Password } from '../validation.js';
import { getSetting, setSetting } from '../settings.js';
import { sha256, safeEqual } from '../crypto.js';

const MAX_FAILED = 5;
const LOCK_SECONDS = 15 * 60;

export function authRoutes(ctx: Ctx): Router {
  const { db, box, cfg } = ctx;
  const r = Router();
  const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: ctx.loginRateLimit ?? 20, standardHeaders: 'draft-7', legacyHeaders: false });

  const cookie = (res: import('express').Response, id: string, maxAge: number) =>
    res.cookie(SESSION_COOKIE, id, { httpOnly: true, sameSite: 'strict', secure: cfg.secureCookies, path: '/', maxAge: maxAge * 1000 });

  r.post(
    '/login',
    limiter,
    wrap(async (req, res) => {
      const { username, password } = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(256) }).parse(req.body);
      const a = db.prepare('SELECT * FROM admins WHERE username = ?').get(username) as
        | { id: number; password_hash: string; totp_enabled: number; failed_logins: number; locked_until: number | null }
        | undefined;
      const ok = await verifyPassword(a?.password_hash ?? (await dummyHash()), password);
      if (a?.locked_until && a.locked_until > now()) {
        audit(db, { label: `admin:${username}`, ip: req.ip }, 'login.locked');
        throw unauthorized('Identifiants incorrects ou compte temporairement verrouillé');
      }
      if (!a || !ok) {
        if (a) {
          const failed = a.failed_logins + 1;
          db.prepare('UPDATE admins SET failed_logins = ?, locked_until = ? WHERE id = ?').run(failed, failed >= MAX_FAILED ? now() + LOCK_SECONDS : null, a.id);
        }
        audit(db, { label: `admin:${username}`, ip: req.ip }, 'login.failed');
        throw unauthorized('Identifiants incorrects ou compte temporairement verrouillé');
      }
      db.prepare('UPDATE admins SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(a.id);
      const stage = a.totp_enabled ? 'totp' : 'full';
      const s = createSession(db, a.id, stage, req.ip);
      cookie(res, s.id, stage === 'totp' ? 300 : 12 * 3600);
      if (stage === 'full') audit(db, { label: `admin:${username}`, ip: req.ip }, 'login.success');
      res.json({ totpRequired: stage === 'totp', csrf: stage === 'full' ? s.csrf : undefined });
    }),
  );

  r.post(
    '/totp',
    limiter,
    wrap(async (req, res) => {
      const { code } = z.object({ code: z.string() }).parse(req.body);
      const sid = req.cookies?.[SESSION_COOKIE] as string | undefined;
      const s = sid ? findSession(db, sid) : undefined;
      if (!sid || !s || s.stage !== 'totp') throw unauthorized('Reconnectez-vous');
      const a = db.prepare('SELECT id, username, totp_secret FROM admins WHERE id = ?').get(s.admin_id) as { id: number; username: string; totp_secret: string };
      if (!checkTotp(box.open(a.totp_secret), code)) {
        audit(db, { label: `admin:${a.username}`, ip: req.ip }, 'login.totp_failed');
        throw unauthorized('Code incorrect');
      }
      deleteSession(db, sid);
      const full = createSession(db, a.id, 'full', req.ip);
      cookie(res, full.id, 12 * 3600);
      audit(db, { label: `admin:${a.username}`, ip: req.ip }, 'login.success');
      res.json({ csrf: full.csrf });
    }),
  );

  r.post('/logout', (req, res) => {
    const sid = req.cookies?.[SESSION_COOKIE] as string | undefined;
    if (sid) deleteSession(db, sid);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.status(204).end();
  });

  r.get('/me', requireAdmin(false), (req, res) => {
    const p = req.principal!;
    if (p.kind !== 'admin') return;
    const t = db.prepare('SELECT totp_enabled FROM admins WHERE id = ?').get(p.id) as { totp_enabled: number };
    res.json({ username: p.username, role: p.role, csrf: p.csrf, totpEnabled: t.totp_enabled === 1 });
  });

  r.post(
    '/totp/setup',
    requireAdmin(false),
    wrap((req, res) => {
      const p = req.principal!;
      if (p.kind !== 'admin') return;
      const secret = newTotpSecret();
      db.prepare('UPDATE admins SET totp_secret = ? WHERE id = ? AND totp_enabled = 0').run(box.seal(secret), p.id);
      res.json({ secret, uri: totpUri(secret, p.username, `Meelu ${cfg.hostname}`) });
    }),
  );

  r.post(
    '/totp/enable',
    requireAdmin(false),
    wrap((req, res) => {
      const p = req.principal!;
      if (p.kind !== 'admin') return;
      const { code } = z.object({ code: z.string() }).parse(req.body);
      const a = db.prepare('SELECT totp_secret, totp_enabled FROM admins WHERE id = ?').get(p.id) as { totp_secret: string | null; totp_enabled: number };
      if (a.totp_enabled) throw badRequest('La double authentification est déjà active');
      if (!a.totp_secret || !checkTotp(box.open(a.totp_secret), code)) throw badRequest('Code incorrect');
      db.prepare('UPDATE admins SET totp_enabled = 1 WHERE id = ?').run(p.id);
      audit(db, actorOf(req), 'admin.totp_enabled', p.username);
      res.json({ totpEnabled: true });
    }),
  );

  r.post(
    '/password',
    requireAdmin(false),
    wrap(async (req, res) => {
      const p = req.principal!;
      if (p.kind !== 'admin') return;
      const { current, next } = z.object({ current: z.string(), next: Password }).parse(req.body);
      const a = db.prepare('SELECT password_hash FROM admins WHERE id = ?').get(p.id) as { password_hash: string };
      if (!(await verifyPassword(a.password_hash, current))) throw forbidden('Mot de passe actuel incorrect');
      db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(await hashPassword(next), p.id);
      deleteAdminSessions(db, p.id);
      audit(db, actorOf(req), 'admin.password_changed', p.username);
      res.status(204).end();
    }),
  );

  return r;
}

/**
 * First-run setup: the installer creates a one-time token (`meelu setup-link`) and the
 * first administrator is created with it. Once an admin exists the endpoint is closed.
 */
export function setupRoutes(ctx: Ctx): Router {
  const { db } = ctx;
  const r = Router();
  const adminCount = () => (db.prepare('SELECT COUNT(*) AS n FROM admins').get() as { n: number }).n;

  r.get('/', (_req, res) => {
    res.json({ needed: adminCount() === 0 });
  });

  r.post(
    '/',
    rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false }),
    wrap(async (req, res) => {
      const body = z.object({ token: z.string().min(10), username: z.string().regex(/^[a-z0-9._-]{3,32}$/), password: Password }).parse(req.body);
      if (adminCount() > 0) throw forbidden('Installation déjà terminée');
      const stored = getSetting(db, 'setup_token');
      if (!stored) throw forbidden('Aucun lien de configuration actif, lancez « meelu setup-link »');
      const [hash, exp] = stored.split(':');
      if (Number(exp) < now() || !safeEqual(hash!, sha256(body.token))) throw forbidden('Lien de configuration invalide ou expiré');
      const ph = await hashPassword(body.password);
      db.transaction(() => {
        db.prepare("INSERT INTO admins (username, password_hash, role, created_at) VALUES (?, ?, 'admin', ?)").run(body.username, ph, now());
        db.prepare("DELETE FROM settings WHERE key = 'setup_token'").run();
      })();
      audit(db, { label: `admin:${body.username}`, ip: req.ip }, 'setup.admin_created', body.username);
      res.status(201).json({ username: body.username });
    }),
  );
  return r;
}

export function issueSetupToken(db: import('../db/index.js').DB, ttlSeconds = 24 * 3600): string {
  const token = (globalThis.crypto.randomUUID() + globalThis.crypto.randomUUID()).replace(/-/g, '');
  setSetting(db, 'setup_token', `${sha256(token)}:${now() + ttlSeconds}`);
  return token;
}
