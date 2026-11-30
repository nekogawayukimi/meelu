import { Router } from 'express';
import { z } from 'zod';
import type { Ctx } from '../app.js';
import { wrap, requireScope, requireAdmin, actorOf } from '../http.js';
import { audit } from '../audit.js';
import { HttpError } from '../errors.js';
import { checkBlacklists, spamStats } from '../services/monitoring.js';
import { createBackup } from '../services/backup.js';
import { currentCertificate } from '../services/certs.js';

const agentData = async <T>(ctx: Ctx, req: Parameters<Ctx['agent']['call']>[0]): Promise<T> => {
  const r = await ctx.agent.call(req);
  if (!r.ok) throw new HttpError(502, 'agent', r.error);
  return r.data as T;
};

/** Supervision: mail queue, spam counters, blocklists, fail2ban bans, certificate, backups. */
export function systemRoutes(ctx: Ctx): Router {
  const r = Router();

  r.get(
    '/system/queue',
    requireScope('stats:read'),
    wrap(async (_req, res) => {
      res.json((await agentData<{ items: unknown[] }>(ctx, { action: 'queue-list' })).items);
    }),
  );

  r.post(
    '/system/queue/flush',
    requireAdmin(),
    wrap(async (req, res) => {
      await agentData(ctx, { action: 'queue-flush' });
      audit(ctx.db, actorOf(req), 'queue.flushed');
      res.status(204).end();
    }),
  );

  r.delete(
    '/system/queue/:id',
    requireAdmin(),
    wrap(async (req, res) => {
      const id = z.string().regex(/^[0-9A-Za-z]{6,20}$/).parse(req.params.id);
      await agentData(ctx, { action: 'queue-delete', id });
      audit(ctx.db, actorOf(req), 'queue.deleted', id);
      res.status(204).end();
    }),
  );

  r.get(
    '/system/spam',
    requireScope('stats:read'),
    wrap(async (_req, res) => {
      try {
        res.json(await spamStats(ctx));
      } catch (e) {
        throw new HttpError(502, 'rspamd', (e as Error).message);
      }
    }),
  );

  r.get(
    '/system/blacklists',
    requireScope('stats:read'),
    wrap(async (_req, res) => {
      res.json(await checkBlacklists(ctx));
    }),
  );

  r.get(
    '/system/health',
    requireScope('stats:read'),
    wrap(async (_req, res) => {
      const cert = currentCertificate(ctx);
      res.json({ certificate: cert && { names: cert.names, source: cert.source, notAfter: cert.notAfter } });
    }),
  );

  // --- fail2ban (administrateurs) ---
  r.get(
    '/system/bans',
    requireAdmin(false),
    wrap(async (_req, res) => {
      res.json((await agentData<{ bans: Record<string, string[]> }>(ctx, { action: 'bans' })).bans);
    }),
  );

  r.delete(
    '/system/bans/:jail/:ip',
    requireAdmin(),
    wrap(async (req, res) => {
      const jail = z.enum(['postfix-sasl', 'dovecot']).parse(req.params.jail);
      const ip = z.union([z.ipv4(), z.ipv6()]).parse(req.params.ip);
      await agentData(ctx, { action: 'unban', jail, ip });
      audit(ctx.db, actorOf(req), 'ban.removed', `${ip} (${jail})`);
      res.status(204).end();
    }),
  );

  // --- Sauvegarde chiffrée (administrateurs) ---
  r.post('/system/backup', requireAdmin(), (req, res) => {
    const { passphrase } = z.object({ passphrase: z.string().min(12, 'Au moins 12 caractères').max(1024) }).parse(req.body);
    const file = createBackup(ctx, passphrase);
    audit(ctx.db, actorOf(req), 'backup.downloaded');
    const date = new Date().toISOString().slice(0, 10);
    res
      .type('application/octet-stream')
      .set('Content-Disposition', `attachment; filename="meelu-${ctx.cfg.hostname}-${date}.meelubk"`)
      .send(file);
  });

  return r;
}
