import { Router } from 'express';
import { z } from 'zod';
import type { Ctx } from '../app.js';
import { wrap, requireScope, requireAdmin, actorOf } from '../http.js';
import { audit } from '../audit.js';
import { DomainName } from '../validation.js';
import { getDomain } from '../services/mail.js';
import { listDkimKeys } from '../services/dkim.js';
import { expectedRecords, type DnsPolicy } from '../dns/records.js';
import { checkRecords } from '../dns/check.js';
import { Cloudflare, CloudflareError, planChanges, applyChanges } from '../dns/cloudflare.js';
import { getSetting } from '../settings.js';
import { now } from '../db/index.js';
import { badRequest, HttpError } from '../errors.js';

export function dnsPolicy(ctx: Ctx): DnsPolicy {
  return {
    hostname: ctx.cfg.hostname,
    dmarcPolicy: (getSetting(ctx.db, 'dmarc_policy') as DnsPolicy['dmarcPolicy']) ?? 'quarantine',
    mtaStsId: getSetting(ctx.db, 'mta_sts_id') ?? '20261130T000000',
  };
}

export function dnsRoutes(ctx: Ctx): Router {
  const { db, box } = ctx;
  const r = Router();

  const expectedFor = (name: string) => {
    const d = getDomain(db, DomainName.parse(name));
    return expectedRecords(d.name, listDkimKeys(db, d.id), dnsPolicy(ctx));
  };

  const cloudflare = (): Cloudflare => {
    const row = db.prepare("SELECT token FROM dns_providers WHERE kind = 'cloudflare'").get() as { token: string } | undefined;
    if (!row) throw badRequest("Cloudflare n'est pas connecté");
    return new Cloudflare(box.open(row.token), ctx.fetchImpl);
  };

  const cfCall = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof CloudflareError) throw new HttpError(502, 'cloudflare', e.message);
      throw e;
    }
  };

  r.get('/domains/:name/dns', requireScope('dns:read'), (req, res) => {
    res.json(expectedFor(String(req.params.name)));
  });

  r.post(
    '/domains/:name/dns/check',
    requireScope('dns:read'),
    wrap(async (req, res) => {
      res.json(await checkRecords(expectedFor(String(req.params.name)), ctx.lookup));
    }),
  );

  r.get(
    '/domains/:name/dns/cloudflare/plan',
    requireScope('dns:read'),
    wrap(async (req, res) => {
      const expected = expectedFor(String(req.params.name));
      const cf = cloudflare();
      const zone = await cfCall(() => cf.zoneFor(expected[0]!.name));
      if (!zone) throw badRequest('Aucune zone Cloudflare ne correspond à ce domaine');
      const plan = planChanges(expected, await cfCall(() => cf.listRecords(zone.id)));
      res.json({ zone, ...plan });
    }),
  );

  r.post(
    '/domains/:name/dns/cloudflare/apply',
    requireScope('dns:write'),
    wrap(async (req, res) => {
      const expected = expectedFor(String(req.params.name));
      const cf = cloudflare();
      const zone = await cfCall(() => cf.zoneFor(expected[0]!.name));
      if (!zone) throw badRequest('Aucune zone Cloudflare ne correspond à ce domaine');
      const plan = planChanges(expected, await cfCall(() => cf.listRecords(zone.id)));
      const applied = await cfCall(() => applyChanges(cf, zone.id, plan.changes));
      audit(db, actorOf(req), 'dns.cloudflare_applied', `${expected[0]!.name} (${applied} enregistrement(s))`);
      res.json({ zone, applied, changes: plan.changes, conflicts: plan.conflicts });
    }),
  );

  // --- Connexion Cloudflare (administrateurs uniquement) ---
  r.get(
    '/dns-provider',
    requireAdmin(false),
    wrap(async (_req, res) => {
      const row = db.prepare("SELECT created_at FROM dns_providers WHERE kind = 'cloudflare'").get() as { created_at: number } | undefined;
      if (!row) return res.json({ connected: false });
      const zones = await cfCall(() => cloudflare().listZones());
      res.json({ connected: true, kind: 'cloudflare', since: row.created_at, zones });
    }),
  );

  r.put(
    '/dns-provider',
    requireAdmin(),
    wrap(async (req, res) => {
      const { token } = z.object({ token: z.string().min(20).max(200).regex(/^[A-Za-z0-9_-]+$/, 'Jeton Cloudflare invalide') }).parse(req.body);
      const cf = new Cloudflare(token, ctx.fetchImpl);
      const v = await cfCall(() => cf.verifyToken());
      if (v.status !== 'active') throw badRequest("Ce jeton Cloudflare n'est pas actif");
      const zones = await cfCall(() => cf.listZones());
      db.prepare(
        "INSERT INTO dns_providers (kind, token, created_at) VALUES ('cloudflare', ?, ?) ON CONFLICT(kind) DO UPDATE SET token = excluded.token, created_at = excluded.created_at",
      ).run(box.seal(token), now());
      audit(db, actorOf(req), 'dns.cloudflare_connected', `${zones.length} zone(s)`);
      res.json({ connected: true, zones });
    }),
  );

  r.delete('/dns-provider', requireAdmin(), (req, res) => {
    db.prepare("DELETE FROM dns_providers WHERE kind = 'cloudflare'").run();
    audit(db, actorOf(req), 'dns.cloudflare_disconnected');
    res.status(204).end();
  });

  // --- Politique MTA-STS publique (servie sur mta-sts.<domaine>) ---
  r.get('/mta-sts-policy', (_req, res) => {
    res.type('text/plain').send(mtaStsPolicy(ctx));
  });

  return r;
}

/** "enforce" only once a trusted certificate is installed in production (see services/certs.ts). */
export function mtaStsPolicy(ctx: Ctx): string {
  const mode = getSetting(ctx.db, 'mta_sts_mode') === 'enforce' ? 'enforce' : 'testing';
  return `version: STSv1\nmode: ${mode}\nmx: ${ctx.cfg.hostname}\nmax_age: 604800\n`;
}
