import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type { Ctx } from '../app.js';
import { wrap, requireScope, requireAdmin, actorOf } from '../http.js';
import { audit } from '../audit.js';
import { DomainName, Email, LocalPart, Password } from '../validation.js';
import * as mail from '../services/mail.js';
import { createDkimPair, listDkimKeys, promotePendingKeys, pickExportKey, privateKeyPem, dkimEnvBlock } from '../services/dkim.js';
import { verifyPassword } from '../auth/passwords.js';
import { forbidden, notFound } from '../errors.js';
import { applyMailConfig } from '../services/apply.js';

const AliasSource = z
  .string()
  .trim()
  .toLowerCase()
  .refine((s) => (s.startsWith('@') ? DomainName.safeParse(s.slice(1)).success : Email.safeParse(s).success), 'Adresse ou catch-all invalide');
const Destinations = z.array(Email).min(1).max(50);

export function mailRoutes(ctx: Ctx): Router {
  const { db, box } = ctx;
  const r = Router();
  const apply = () => applyMailConfig(db, ctx.cfg, box, ctx.agent);

  // --- Domaines ---
  r.get('/domains', requireScope('domains:read'), (_req, res) => {
    res.json(mail.listDomains(db));
  });

  r.post(
    '/domains',
    requireScope('domains:write'),
    wrap(async (req, res) => {
      const { name } = z.object({ name: DomainName }).parse(req.body);
      const d = mail.createDomain(db, box, name);
      audit(db, actorOf(req), 'domain.created', name);
      const applied = await apply();
      res.status(201).json({ ...d, applied });
    }),
  );

  r.get('/domains/:name', requireScope('domains:read'), (req, res) => {
    const d = mail.getDomain(db, DomainName.parse(req.params.name));
    res.json({ ...d, dkim: listDkimKeys(db, d.id) });
  });

  r.delete(
    '/domains/:name',
    requireScope('domains:write'),
    wrap(async (req, res) => {
      const name = DomainName.parse(req.params.name);
      mail.deleteDomain(db, name);
      audit(db, actorOf(req), 'domain.deleted', name);
      await apply();
      res.status(204).end();
    }),
  );

  r.post(
    '/domains/:name/dkim/rotate',
    requireScope('domains:write'),
    wrap(async (req, res) => {
      const d = mail.getDomain(db, DomainName.parse(req.params.name));
      const keys = createDkimPair(db, box, d.id);
      audit(db, actorOf(req), 'dkim.rotation_started', `${d.name} ${keys.map((k) => k.selector).join(',')}`);
      res.status(201).json(keys);
    }),
  );

  r.post(
    '/domains/:name/dkim/promote',
    requireScope('domains:write'),
    wrap(async (req, res) => {
      const d = mail.getDomain(db, DomainName.parse(req.params.name));
      const n = promotePendingKeys(db, d.id);
      audit(db, actorOf(req), 'dkim.promoted', d.name);
      const applied = n ? await apply() : undefined;
      res.json({ promoted: n, applied });
    }),
  );

  /**
   * `.env` block for a web app that signs its own mail (DKIM_SELECTOR, DKIM_DOMAIN,
   * DKIM_PASSPHRASE, DKIM_PRIVATE_KEY). The private key leaves the server here, so:
   * logged-in full admins only (never an API key), the admin password is asked again,
   * attempts are rate-limited, every export is audited and the response is never cached.
   */
  r.post(
    '/domains/:name/dkim/env',
    requireAdmin(true),
    rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false }),
    wrap(async (req, res) => {
      const p = req.principal!;
      if (p.kind !== 'admin') return;
      const body = z
        .object({
          password: z.string().min(1).max(256),
          algorithm: z.enum(['rsa', 'ed25519']).default('rsa'),
          selector: z.string().regex(/^[a-z0-9-]{1,63}$/).optional(),
        })
        .parse(req.body);
      const d = mail.getDomain(db, DomainName.parse(req.params.name));
      const a = db.prepare('SELECT password_hash FROM admins WHERE id = ?').get(p.id) as { password_hash: string };
      if (!(await verifyPassword(a.password_hash, body.password))) {
        audit(db, actorOf(req), 'dkim.env_export_denied', d.name);
        throw forbidden('Mot de passe incorrect');
      }
      const key = pickExportKey(db, d.id, body.algorithm, body.selector);
      if (!key) throw notFound('Clé DKIM');
      const pem = privateKeyPem(db, box, key.id);
      audit(db, actorOf(req), 'dkim.env_exported', `${d.name} ${key.selector}`);
      res.set('Cache-Control', 'no-store');
      res.json({
        domain: d.name,
        selector: key.selector,
        algorithm: key.algorithm,
        status: key.status,
        env: dkimEnvBlock(d.name, key.selector, pem),
      });
    }),
  );

  // --- Boîtes ---
  r.get('/mailboxes', requireScope('mailboxes:read'), (req, res) => {
    const domain = req.query.domain ? DomainName.parse(req.query.domain) : undefined;
    res.json(mail.listMailboxes(db, domain));
  });

  // Espace utilisé par boîte (Mio), lu par meelu-agent auprès de Dovecot.
  r.get(
    '/mailboxes/usage',
    requireScope('mailboxes:read'),
    wrap(async (_req, res) => {
      const r = await ctx.agent.call({ action: 'quota-usage' });
      if (!r.ok) return res.status(502).json({ error: 'agent', message: r.error });
      const usage = ((r.data as { usage?: Record<string, number> })?.usage ?? {}) as Record<string, number>;
      res.json(Object.fromEntries(Object.entries(usage).map(([k, v]) => [k, Math.round((v / 1024) * 10) / 10])));
    }),
  );

  r.post(
    '/mailboxes',
    requireScope('mailboxes:write'),
    wrap(async (req, res) => {
      const b = z
        .object({
          address: Email,
          name: z.string().max(128).default(''),
          password: Password,
          quotaMb: z.number().int().min(0).max(10_000_000).default(5120),
          sendOnly: z.boolean().default(false),
        })
        .parse(req.body);
      const m = await mail.createMailbox(db, b);
      audit(db, actorOf(req), 'mailbox.created', m.address);
      res.status(201).json(m);
    }),
  );

  r.get('/mailboxes/:address', requireScope('mailboxes:read'), (req, res) => {
    res.json(mail.getMailbox(db, Email.parse(req.params.address)));
  });

  r.patch(
    '/mailboxes/:address',
    requireScope('mailboxes:write'),
    wrap(async (req, res) => {
      const address = Email.parse(req.params.address);
      const patch = z
        .object({
          name: z.string().max(128).optional(),
          password: Password.optional(),
          quotaMb: z.number().int().min(0).max(10_000_000).optional(),
          active: z.boolean().optional(),
          sendOnly: z.boolean().optional(),
        })
        .strict()
        .parse(req.body);
      const m = await mail.updateMailbox(db, address, patch);
      audit(db, actorOf(req), patch.password ? 'mailbox.password_changed' : 'mailbox.updated', address);
      res.json(m);
    }),
  );

  r.delete('/mailboxes/:address', requireScope('mailboxes:write'), (req, res) => {
    const address = Email.parse(req.params.address);
    mail.deleteMailbox(db, address);
    audit(db, actorOf(req), 'mailbox.deleted', address);
    res.status(204).end();
  });

  // --- Alias ---
  r.get('/aliases', requireScope('aliases:read'), (req, res) => {
    const domain = req.query.domain ? DomainName.parse(req.query.domain) : undefined;
    res.json(mail.listAliases(db, domain));
  });

  r.post('/aliases', requireScope('aliases:write'), (req, res) => {
    const b = z.object({ source: AliasSource, destinations: Destinations }).parse(req.body);
    const a = mail.createAlias(db, b);
    audit(db, actorOf(req), 'alias.created', a.source);
    res.status(201).json(a);
  });

  r.patch('/aliases/:source', requireScope('aliases:write'), (req, res) => {
    const source = AliasSource.parse(req.params.source);
    const patch = z.object({ destinations: Destinations.optional(), active: z.boolean().optional() }).strict().parse(req.body);
    const a = mail.updateAlias(db, source, patch);
    audit(db, actorOf(req), 'alias.updated', source);
    res.json(a);
  });

  r.delete('/aliases/:source', requireScope('aliases:write'), (req, res) => {
    const source = AliasSource.parse(req.params.source);
    mail.deleteAlias(db, source);
    audit(db, actorOf(req), 'alias.deleted', source);
    res.status(204).end();
  });

  // Used by the UI to suggest a local part without a round trip per keystroke.
  r.get('/validate/local-part/:v', (req, res) => {
    res.json({ valid: LocalPart.safeParse(req.params.v).success });
  });

  return r;
}
