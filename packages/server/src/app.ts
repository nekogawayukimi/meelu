import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from './db/index.js';
import type { Config } from './config.js';
import type { SecretBox } from './crypto.js';
import type { Agent } from './agentClient.js';
import type { Lookup } from './dns/check.js';
import { publicLookup } from './dns/check.js';
import { authenticate, errorHandler } from './http.js';
import { authRoutes, setupRoutes } from './routes/auth.js';
import { mailRoutes } from './routes/mail.js';
import { dnsRoutes, mtaStsPolicy } from './routes/dns.js';
import { adminRoutes } from './routes/admin.js';
import { certRoutes } from './routes/certs.js';
import { listRoutes } from './routes/lists.js';
import { systemRoutes } from './routes/system.js';
import type { DnsblLookup } from './services/monitoring.js';
import type { AcmeFactory } from './services/certs.js';
import { now } from './db/index.js';
import { HttpError } from './errors.js';

export interface Ctx {
  db: DB;
  cfg: Config;
  box: SecretBox;
  agent: Agent;
  lookup: Lookup;
  fetchImpl?: typeof fetch;
  loginRateLimit?: number;
  apiRateLimit?: number;
  /** ACME client factory (Let's Encrypt by default; tests use a fake CA). */
  acme?: AcmeFactory;
  /** Called after a new certificate is installed, so the HTTPS listener can switch to it. */
  onTlsChange?: (fullchain: string, key: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** DNS blocklist resolver (system resolver by default). */
  dnsbl?: DnsblLookup;
}

/** HTTP-01 answer for Let's Encrypt, stored in the database by the certificate service. */
function acmeChallenge(ctx: Ctx): express.RequestHandler {
  return (req, res) => {
    const token = String(req.params.token);
    const row = /^[A-Za-z0-9_-]{16,128}$/.test(token)
      ? (ctx.db.prepare('SELECT key_authorization FROM acme_challenges WHERE token = ? AND expires_at > ?').get(token, now()) as { key_authorization: string } | undefined)
      : undefined;
    if (!row) return res.status(404).type('text/plain').send('not found');
    res.type('text/plain').send(row.key_authorization);
  };
}

/**
 * Plain HTTP listener (port 80 in production): answers ACME challenges and redirects
 * everything else to the HTTPS interface. Nothing else is ever served in clear.
 */
export function createHttpApp(ctx: Ctx, httpsPort: number) {
  const app = express();
  app.disable('x-powered-by');
  app.get('/.well-known/acme-challenge/:token', acmeChallenge(ctx));
  app.use((req, res) => {
    const port = httpsPort === 443 ? '' : `:${httpsPort}`;
    const path = req.originalUrl.startsWith('/') ? req.originalUrl : '/';
    res.redirect(301, `https://${ctx.cfg.hostname}${port}${path}`);
  });
  return app;
}

export function createApp(input: Omit<Ctx, 'lookup'> & { lookup?: Lookup }) {
  const ctx: Ctx = { ...input, lookup: input.lookup ?? publicLookup() };
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', ctx.cfg.trustProxy);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: { 'img-src': ["'self'", 'data:'], 'connect-src': ["'self'"], 'frame-ancestors': ["'none'"] },
      },
      strictTransportSecurity: ctx.cfg.secureCookies ? { maxAge: 31536000, includeSubDomains: false } : false,
    }),
  );

  // MTA-STS policy, served for the mta-sts.<domain> host names (CNAME to this server).
  app.get('/.well-known/mta-sts.txt', (_req, res) => {
    res.type('text/plain').send(mtaStsPolicy(ctx));
  });
  app.get('/.well-known/acme-challenge/:token', acmeChallenge(ctx));
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  const api = express.Router();
  api.use(express.json({ limit: '256kb' }));
  api.use(cookieParser());
  api.use(rateLimit({ windowMs: 60_000, limit: ctx.apiRateLimit ?? 600, standardHeaders: 'draft-7', legacyHeaders: false }));
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use('/setup', setupRoutes(ctx));
  api.use(authenticate(ctx.db, ctx.cfg.mode));
  api.use('/auth', authRoutes(ctx));
  api.use(mailRoutes(ctx));
  api.use(listRoutes(ctx));
  api.use(dnsRoutes(ctx));
  api.use(adminRoutes(ctx));
  api.use(certRoutes(ctx));
  api.use(systemRoutes(ctx));
  api.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'Route inconnue')));
  api.use(errorHandler);
  app.use('/api/v1', api);

  // Compiled React UI (single page app).
  if (ctx.cfg.webDir && existsSync(ctx.cfg.webDir)) {
    const dir = ctx.cfg.webDir;
    app.use(express.static(dir, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(join(dir, 'index.html')));
  }
  return app;
}
