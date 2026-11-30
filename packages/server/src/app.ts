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
  api.use(dnsRoutes(ctx));
  api.use(adminRoutes(ctx));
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
