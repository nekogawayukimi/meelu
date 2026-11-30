import { Router } from 'express';
import { z } from 'zod';
import type { Ctx } from '../app.js';
import { wrap, requireAdmin, requireScope, actorOf } from '../http.js';
import { audit, listAudit } from '../audit.js';
import { createApiKey, toPublic, Scope, Cidr, SCOPES, type ApiKeyRow } from '../auth/apikeys.js';
import { Mode } from '../config.js';
import { getSetting, setSetting, getMode } from '../settings.js';
import { now } from '../db/index.js';
import { notFound } from '../errors.js';
import { stats } from '../services/mail.js';
import { applyMailConfig, settingsList, uiHostname } from '../services/apply.js';
import { renewIfNeeded } from '../services/certs.js';
import { DomainName } from '../validation.js';

export function adminRoutes(ctx: Ctx): Router {
  const { db } = ctx;
  const r = Router();

  // --- Clés API ---
  r.get('/api-keys', requireAdmin(false), (_req, res) => {
    res.json({ scopes: SCOPES, keys: (db.prepare('SELECT * FROM api_keys ORDER BY id DESC').all() as ApiKeyRow[]).map(toPublic) });
  });

  r.post('/api-keys', requireAdmin(), (req, res) => {
    const b = z
      .object({
        name: z.string().trim().min(1).max(80),
        scopes: z.array(Scope).min(1),
        allowedIps: z.array(Cidr).max(50).default([]),
        expiresInDays: z.number().int().min(1).max(3650).nullable().default(365),
      })
      .parse(req.body);
    const { key, record } = createApiKey(db, {
      name: b.name,
      scopes: [...new Set(b.scopes)],
      allowedIps: b.allowedIps,
      expiresAt: b.expiresInDays ? now() + b.expiresInDays * 86400 : null,
    });
    audit(db, actorOf(req), 'apikey.created', `${record.name} (${record.prefix})`);
    // The full key is returned once and never stored.
    res.status(201).json({ key, record });
  });

  r.delete('/api-keys/:id', requireAdmin(), (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    const row = db.prepare('SELECT name, prefix FROM api_keys WHERE id = ?').get(id) as { name: string; prefix: string } | undefined;
    if (!row) throw notFound('Clé');
    db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now(), id);
    audit(db, actorOf(req), 'apikey.revoked', `${row.name} (${row.prefix})`);
    res.status(204).end();
  });

  // --- Paramètres ---
  const readSettings = () => ({
    hostname: ctx.cfg.hostname,
    heloName: getSetting(db, 'helo_name') ?? null,
    mode: getMode(db, ctx.cfg.mode),
    adminIps: settingsList(db, 'admin_ips'),
    lanNetworks: settingsList(db, 'lan_networks'),
    sshPort: Number(getSetting(db, 'ssh_port') ?? 22),
    dmarcPolicy: getSetting(db, 'dmarc_policy') ?? 'quarantine',
    relayHost: getSetting(db, 'relay_host') ?? null,
    relayUser: getSetting(db, 'relay_user') ?? null,
    proxy: ctx.cfg.proxy,
    uiHostname: uiHostname(db, ctx.cfg),
    relayPasswordSet: !!getSetting(db, 'relay_password'),
    firewall: getSetting(db, 'firewall') === 'none' ? 'none' : 'nftables',
  });

  r.get('/settings', requireAdmin(false), (_req, res) => {
    res.json(readSettings());
  });

  r.patch(
    '/settings',
    requireAdmin(),
    wrap(async (req, res) => {
      const b = z
        .object({
          mode: Mode.optional(),
          adminIps: z.array(Cidr).max(100).optional(),
          lanNetworks: z.array(Cidr).max(100).optional(),
          sshPort: z.number().int().min(1).max(65535).optional(),
          dmarcPolicy: z.enum(['none', 'quarantine', 'reject']).optional(),
          firewall: z.enum(['nftables', 'none']).optional(),
          relayHost: z.string().regex(/^\[[A-Za-z0-9.-]+\]:\d{1,5}$/, 'Format attendu : [hôte]:port').nullable().optional(),
          relayUser: z.string().trim().max(200).regex(/^\S+$/, 'Identifiant sans espace').nullable().optional(),
          relayPassword: z.string().min(1).max(500).regex(/^[^\r\n]+$/, 'Mot de passe sur une seule ligne').nullable().optional(),
          uiHostname: DomainName.nullable().optional(),
          /** Reverse DNS (PTR) name of the server's IP, announced in HELO when it differs from hostname. */
          heloName: DomainName.nullable().optional(),
          /** Required when switching mode, to avoid accidental switches. */
          confirmHostname: z.string().optional(),
        })
        .strict()
        .parse(req.body);
      const before = readSettings();
      if (b.mode && b.mode !== before.mode && b.confirmHostname !== ctx.cfg.hostname) {
        res.status(400).json({ error: 'confirmation', message: 'Tapez le nom d’hôte du serveur pour confirmer le changement de mode' });
        return;
      }
      // Switching to production without an admin allowlist would lock nobody out but expose the UI:
      // keep the current client in the list automatically.
      if (b.mode === 'prod' && before.mode !== 'prod' && !(b.adminIps ?? before.adminIps).length && req.ip) {
        b.adminIps = [req.ip.replace(/^::ffff:/, '')];
      }
      if (b.mode) setSetting(db, 'mode', b.mode);
      if (b.adminIps) setSetting(db, 'admin_ips', JSON.stringify(b.adminIps));
      if (b.lanNetworks) setSetting(db, 'lan_networks', JSON.stringify(b.lanNetworks));
      if (b.sshPort) setSetting(db, 'ssh_port', String(b.sshPort));
      if (b.dmarcPolicy) setSetting(db, 'dmarc_policy', b.dmarcPolicy);
      if (b.firewall) setSetting(db, 'firewall', b.firewall);
      if (b.relayHost !== undefined) {
        if (b.relayHost) setSetting(db, 'relay_host', b.relayHost);
        else db.prepare("DELETE FROM settings WHERE key = 'relay_host'").run();
      }
      if (b.relayUser !== undefined) {
        if (b.relayUser) setSetting(db, 'relay_user', b.relayUser);
        else db.prepare("DELETE FROM settings WHERE key IN ('relay_user', 'relay_password')").run();
      }
      if (b.relayPassword !== undefined) {
        if (b.relayPassword) setSetting(db, 'relay_password', ctx.box.seal(b.relayPassword));
        else db.prepare("DELETE FROM settings WHERE key = 'relay_password'").run();
      }
      if (b.uiHostname !== undefined) {
        if (b.uiHostname && b.uiHostname !== ctx.cfg.hostname) setSetting(db, 'ui_hostname', b.uiHostname);
        else db.prepare("DELETE FROM settings WHERE key = 'ui_hostname'").run();
      }
      if (b.heloName !== undefined) {
        if (b.heloName && b.heloName !== ctx.cfg.hostname) setSetting(db, 'helo_name', b.heloName);
        else db.prepare("DELETE FROM settings WHERE key = 'helo_name'").run();
      }
      const after = readSettings();
      audit(db, actorOf(req), 'settings.updated', Object.keys(b).filter((k) => k !== 'confirmHostname').join(','));
      const needsApply = ['mode', 'lanNetworks', 'sshPort', 'relayHost', 'relayUser', 'relayPassword', 'firewall', 'uiHostname', 'heloName'].some((k) => k in b);
      const applied = needsApply ? await applyMailConfig(db, ctx.cfg, ctx.box, ctx.agent) : undefined;
      // A new interface domain must enter the certificate: checked now, in the background.
      if (b.uiHostname !== undefined && ctx.cfg.proxy === 'nginx') void renewIfNeeded(ctx, { actor: actorOf(req) }).catch(() => undefined);
      res.json({ settings: after, applied });
    }),
  );

  // --- Journal et état ---
  r.get('/audit', requireAdmin(false), (req, res) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), before: z.coerce.number().int().optional() }).parse(req.query);
    res.json(listAudit(db, q.limit, q.before));
  });

  r.get(
    '/system/status',
    requireScope('stats:read'),
    wrap(async (_req, res) => {
      const agent = await ctx.agent.call({ action: 'status' });
      res.json({
        hostname: ctx.cfg.hostname,
        mode: getMode(db, ctx.cfg.mode),
        counts: stats(db),
        services: agent.ok ? (agent.data as { services: Record<string, string> }).services : null,
        agentError: agent.ok ? undefined : agent.error,
      });
    }),
  );

  r.post(
    '/system/apply',
    requireAdmin(),
    wrap(async (req, res) => {
      const result = await applyMailConfig(db, ctx.cfg, ctx.box, ctx.agent);
      audit(db, actorOf(req), 'system.config_applied', result.ok ? 'ok' : 'échec partiel');
      res.status(result.ok ? 200 : 502).json(result);
    }),
  );

  return r;
}
