import { Router } from 'express';
import { z } from 'zod';
import type { Ctx } from '../app.js';
import { wrap, requireAdmin, actorOf } from '../http.js';
import { audit } from '../audit.js';
import { setSetting, getSetting } from '../settings.js';
import {
  certSettings,
  certState,
  publicCertState,
  currentCertificate,
  planCertificate,
  renewalReason,
  renewIfNeeded,
  certificateHistory,
  RENEW_BEFORE_DAYS,
} from '../services/certs.js';

/** Certificate status and Let's Encrypt settings. Administrators only: no API key scope reaches it. */
export function certRoutes(ctx: Ctx): Router {
  const r = Router();

  r.get(
    '/certificates',
    requireAdmin(false),
    wrap(async (_req, res) => {
      const settings = certSettings(ctx);
      const plan = await planCertificate(ctx);
      const current = currentCertificate(ctx);
      res.json({
        current,
        plan,
        renewal: renewalReason(current, plan, settings),
        renewBeforeDays: RENEW_BEFORE_DAYS,
        state: publicCertState(ctx),
        settings,
        httpPort: ctx.cfg.acmeHttpPort ?? null,
        mtaSts: getSetting(ctx.db, 'mta_sts_mode') === 'enforce' ? 'enforce' : 'testing',
        history: certificateHistory(ctx),
      });
    }),
  );

  r.post(
    '/certificates/renew',
    requireAdmin(),
    wrap(async (req, res) => {
      const actor = actorOf(req);
      audit(ctx.db, actor, 'cert.renew_requested');
      const out = await renewIfNeeded(ctx, { force: true, actor });
      res.status(out.action === 'failed' ? 502 : 200).json(out);
    }),
  );

  r.put('/certificates/settings', requireAdmin(), (req, res) => {
    const b = z
      .object({
        acme: z.enum(['auto', 'off']),
        challenge: z.enum(['auto', 'http-01', 'dns-01']),
        staging: z.boolean(),
        email: z.union([z.email().max(254), z.literal(''), z.null()]),
      })
      .parse(req.body);
    setSetting(ctx.db, 'acme', b.acme);
    setSetting(ctx.db, 'acme_challenge', b.challenge);
    setSetting(ctx.db, 'acme_staging', b.staging ? '1' : '0');
    setSetting(ctx.db, 'acme_email', b.email ?? '');
    // A settings change allows an immediate new attempt.
    const st = certState(ctx);
    delete st.nextAttempt;
    setSetting(ctx.db, 'cert_state', JSON.stringify(st));
    audit(ctx.db, actorOf(req), 'cert.settings', `${b.acme}, ${b.challenge}${b.staging ? ', staging' : ''}`);
    res.json(certSettings(ctx));
  });

  return r;
}
