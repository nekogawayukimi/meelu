import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { ZodError } from 'zod';
import type { DB } from './db/index.js';
import { findSession } from './auth/sessions.js';
import { verifyApiKey, ipAllowed, type ApiKeyPublic, type Scope } from './auth/apikeys.js';
import { HttpError, unauthorized, forbidden } from './errors.js';
import type { Actor } from './audit.js';
import type { Mode } from './config.js';
import { getMode } from './settings.js';
import { settingsList } from './services/apply.js';

export const SESSION_COOKIE = 'meelu_session';

export interface AdminPrincipal {
  kind: 'admin';
  id: number;
  username: string;
  role: 'admin' | 'readonly';
  csrf: string;
  sessionId: string;
}
export interface KeyPrincipal {
  kind: 'apikey';
  key: ApiKeyPublic;
}
export type Principal = AdminPrincipal | KeyPrincipal;

declare module 'express-serve-static-core' {
  interface Request {
    principal?: Principal;
  }
}

export const actorOf = (req: Request): Actor => ({
  label: !req.principal ? 'anonyme' : req.principal.kind === 'admin' ? `admin:${req.principal.username}` : `apikey:${req.principal.key.name}`,
  ip: req.ip,
});

export const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown> | unknown): RequestHandler =>
  (req, res, next) => {
    Promise.resolve(fn(req, res)).catch(next);
  };

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Resolves the caller from either an admin session cookie or an API key.
 * Session requests that change state must carry the CSRF token in X-CSRF-Token.
 * In production mode, session access is limited to the admin IP allowlist.
 */
export function authenticate(db: DB, fallbackMode: Mode): RequestHandler {
  return (req, _res, next) => {
    const auth = req.get('authorization');
    if (auth?.startsWith('Bearer ')) {
      const r = verifyApiKey(db, auth.slice(7).trim(), req.ip);
      if (!r.ok) return next(unauthorized(r.reason === 'ip' ? 'Adresse IP non autorisée pour cette clé' : 'Clé API invalide, expirée ou révoquée'));
      req.principal = { kind: 'apikey', key: r.key };
      return next();
    }
    const sid = req.cookies?.[SESSION_COOKIE] as string | undefined;
    if (!sid) return next();
    const s = findSession(db, sid);
    if (!s || s.stage !== 'full') return next();
    if (getMode(db, fallbackMode) === 'prod' && !ipAllowed(req.ip, settingsList(db, 'admin_ips'))) {
      return next(forbidden("Interface d'administration non autorisée depuis cette adresse IP"));
    }
    if (!SAFE_METHODS.has(req.method) && req.get('x-csrf-token') !== s.csrf_token) {
      return next(forbidden('Jeton CSRF manquant ou invalide'));
    }
    const a = db.prepare('SELECT id, username, role FROM admins WHERE id = ?').get(s.admin_id) as
      | { id: number; username: string; role: 'admin' | 'readonly' }
      | undefined;
    if (!a) return next();
    req.principal = { kind: 'admin', ...a, csrf: s.csrf_token, sessionId: sid };
    next();
  };
}

/** Admin sessions get every scope (read-only admins only the :read ones); API keys need the scope explicitly. */
export function requireScope(scope: Scope): RequestHandler {
  return (req, _res, next) => {
    const p = req.principal;
    if (!p) return next(unauthorized());
    if (p.kind === 'admin') {
      if (p.role === 'readonly' && !scope.endsWith(':read')) return next(forbidden('Compte en lecture seule'));
      return next();
    }
    if (!p.key.scopes.includes(scope)) return next(forbidden(`Portée requise : ${scope}`));
    next();
  };
}

/** Endpoints that manage the server itself (keys, settings, audit) are never reachable with an API key. */
export function requireAdmin(write = true): RequestHandler {
  return (req, _res, next) => {
    const p = req.principal;
    if (!p) return next(unauthorized());
    if (p.kind !== 'admin') return next(forbidden('Réservé aux administrateurs connectés'));
    if (write && p.role !== 'admin') return next(forbidden('Compte en lecture seule'));
    next();
  };
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof ZodError) {
    res.status(400).json({ error: 'validation', message: 'Données invalides', issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.code, message: err.message });
    return;
  }
  if ((err as { type?: string }).type === 'entity.parse.failed') {
    res.status(400).json({ error: 'bad_request', message: 'JSON invalide' });
    return;
  }
  console.error(err);
  res.status(500).json({ error: 'internal', message: 'Erreur interne' });
}
