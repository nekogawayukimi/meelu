import { X509Certificate, generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import * as acme from 'acme-client';
import type { Ctx } from '../app.js';
import type { Actor } from '../audit.js';
import { audit } from '../audit.js';
import { now } from '../db/index.js';
import { getMode, getSetting, setSetting } from '../settings.js';
import { Cloudflare, ACME_COMMENT, type CfRecord, type CfZone, planChanges, applyChanges } from '../dns/cloudflare.js';
import { expectedRecords } from '../dns/records.js';
import { listDkimKeys } from './dkim.js';
import { TLS_DIR } from '../configgen/postfix.js';
import { dnsPolicy } from '../routes/dns.js';
import { uiHostname } from './apply.js';

/**
 * Server certificate: one certificate for the mail host name plus mta-sts.<domain> for every
 * active domain, issued by Let's Encrypt and renewed 30 days before expiry.
 *
 * Each name is validated with HTTP-01 (port 80 answered by Meelu) or DNS-01 (temporary TXT
 * record through Cloudflare). The private key is generated here, sent once to meelu-agent which
 * installs it for Postfix, Dovecot and the web interface, and kept sealed in the database.
 */

export type Method = 'http-01' | 'dns-01';
export type Source = 'acme' | 'acme-staging' | 'internal' | 'other';

export interface CertInfo {
  names: string[];
  issuer: string;
  source: Source;
  notBefore: number;
  notAfter: number;
  fingerprint: string;
}

export interface PlannedName {
  name: string;
  method: Method | null;
  /** Why the name cannot be validated, when method is null. */
  reason?: string;
}

export interface CertPlan {
  enabled: boolean;
  /** Why no certificate can be requested at all (host name not validable, ACME turned off…). */
  blocked?: string;
  names: PlannedName[];
}

export interface CertState {
  running?: boolean;
  lastAttempt?: number;
  lastSuccess?: number;
  lastError?: string;
  /** When lastError happened (lastAttempt moves as soon as a new attempt starts). */
  lastFailure?: number;
  failures?: number;
  nextAttempt?: number;
}

export const RENEW_BEFORE_DAYS = 30;
const DAY = 86400;

/** Subset of acme-client's Client used here, so tests can provide a fake CA. */
export interface AcmeClient {
  createAccount(data: { termsOfServiceAgreed: boolean; contact?: string[] }): Promise<unknown>;
  getAccountUrl(): string;
  createOrder(data: { identifiers: { type: 'dns'; value: string }[] }): Promise<acme.Order>;
  getAuthorizations(order: acme.Order): Promise<acme.Authorization[]>;
  getChallengeKeyAuthorization(challenge: acme.Authorization['challenges'][number]): Promise<string>;
  completeChallenge(challenge: acme.Authorization['challenges'][number]): Promise<unknown>;
  waitForValidStatus<T>(item: T): Promise<T>;
  finalizeOrder(order: acme.Order, csr: Buffer | string): Promise<acme.Order>;
  getCertificate(order: acme.Order): Promise<string>;
}

export type AcmeFactory = (opts: { directoryUrl: string; accountKey: string; accountUrl?: string | undefined }) => AcmeClient;

export const defaultAcmeFactory: AcmeFactory = (opts) =>
  new acme.Client({ directoryUrl: opts.directoryUrl, accountKey: opts.accountKey, ...(opts.accountUrl ? { accountUrl: opts.accountUrl } : {}) });

export function directoryUrl(staging: boolean): string {
  return staging ? acme.directory.letsencrypt.staging : acme.directory.letsencrypt.production;
}

// --- Certificate inspection -------------------------------------------------------------

export function readCertInfo(pem: string): CertInfo {
  const c = new X509Certificate(pem);
  const names = (c.subjectAltName ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('DNS:'))
    .map((s) => s.slice(4).toLowerCase());
  const issuer = c.issuer.replace(/\n/g, ', ');
  const source: Source = /Meelu CA interne/.test(issuer)
    ? 'internal'
    : /\(STAGING\)|Fake LE|Staging/i.test(issuer)
      ? 'acme-staging'
      : /Let's Encrypt/i.test(issuer)
        ? 'acme'
        : 'other';
  return {
    names,
    issuer,
    source,
    notBefore: Math.floor(Date.parse(c.validFrom) / 1000),
    notAfter: Math.floor(Date.parse(c.validTo) / 1000),
    fingerprint: c.fingerprint256,
  };
}

export function certPath(ctx: Ctx): string {
  return ctx.cfg.tlsCertPath ?? `${TLS_DIR}/${ctx.cfg.hostname}/fullchain.pem`;
}

/** The certificate actually installed on disk (what Postfix, Dovecot and the UI serve). */
export function currentCertificate(ctx: Ctx): CertInfo | null {
  const p = certPath(ctx);
  if (!existsSync(p)) return null;
  try {
    return readCertInfo(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/** Keeps only the PEM blocks, one newline between them, as the agent expects. */
export function normaliseChain(chain: string): string {
  const blocks = chain.replace(/\r/g, '').match(/-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+?-----END CERTIFICATE-----/g);
  if (!blocks?.length) throw new Error('Chaîne de certificats vide');
  return blocks.join('\n') + '\n';
}

// --- Settings ---------------------------------------------------------------------------

export interface CertSettings {
  acme: 'auto' | 'off';
  challenge: 'auto' | Method;
  staging: boolean;
  email: string | null;
}

export function certSettings(ctx: Ctx): CertSettings {
  const { db } = ctx;
  return {
    acme: getSetting(db, 'acme') === 'off' ? 'off' : 'auto',
    challenge: (getSetting(db, 'acme_challenge') as CertSettings['challenge']) ?? 'auto',
    staging: getSetting(db, 'acme_staging') === '1',
    email: getSetting(db, 'acme_email') || null,
  };
}

export function certState(ctx: Ctx): CertState {
  const v = getSetting(ctx.db, 'cert_state');
  return v ? (JSON.parse(v) as CertState) : {};
}

/** The stored state, with running taken from this process (a crash mid-attempt leaves it stale). */
export function publicCertState(ctx: Ctx): CertState {
  const s = certState(ctx);
  s.running = running !== null;
  if (s.lastError && s.lastFailure === undefined && !s.running) s.lastFailure = s.lastAttempt;
  return s;
}

function saveState(ctx: Ctx, s: CertState): void {
  setSetting(ctx.db, 'cert_state', JSON.stringify(s));
}

// --- Planning ---------------------------------------------------------------------------

function cloudflareClient(ctx: Ctx): Cloudflare | null {
  const row = ctx.db.prepare("SELECT token FROM dns_providers WHERE kind = 'cloudflare'").get() as { token: string } | undefined;
  return row ? new Cloudflare(ctx.box.open(row.token), ctx.fetchImpl) : null;
}

function zoneOf(zones: CfZone[], name: string): CfZone | undefined {
  return zones.filter((z) => name === z.name || name.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0];
}

export function wantedNames(ctx: Ctx): string[] {
  const domains = ctx.db.prepare('SELECT name FROM domains WHERE active = 1 ORDER BY name').all() as { name: string }[];
  const host = ctx.cfg.hostname.toLowerCase();
  // Behind nginx, the interface may live on its own (sub-)domain, covered by the same certificate.
  const ui = ctx.cfg.proxy === 'nginx' ? uiHostname(ctx.db, ctx.cfg).toLowerCase() : host;
  return [...new Set([host, ui, ...domains.map((d) => `mta-sts.${d.name}`)])];
}

/**
 * Decides, for every wanted name, how it can be validated.
 *  - DNS-01 when the name's zone is in the connected Cloudflare account;
 *  - HTTP-01 in production when Meelu answers on port 80 and the name points here
 *    (the host name always does, mta-sts.<domain> must have its CNAME).
 * Names that cannot be validated are left out, except the host name which is required.
 */
export async function planCertificate(ctx: Ctx): Promise<CertPlan> {
  const settings = certSettings(ctx);
  const mode = getMode(ctx.db, ctx.cfg.mode);
  const host = ctx.cfg.hostname.toLowerCase();
  const names = wantedNames(ctx);
  if (settings.acme === 'off') return { enabled: false, blocked: 'Let’s Encrypt est désactivé dans les paramètres.', names: names.map((name) => ({ name, method: null })) };
  if (!host.includes('.') || /\.(localhost|local|lan|internal|home\.arpa)$/.test(host)) {
    return { enabled: false, blocked: `${host} n'est pas un nom public : le certificat interne est conservé.`, names: names.map((name) => ({ name, method: null })) };
  }

  let zones: CfZone[] = [];
  let cfError: string | undefined;
  const cf = cloudflareClient(ctx);
  if (cf) {
    try {
      zones = await cf.listZones();
    } catch (e) {
      cfError = (e as Error).message;
    }
  }
  const httpReady = mode === 'prod' && !!ctx.cfg.acmeHttpPort;

  const out: PlannedName[] = [];
  for (const name of names) {
    const dnsOk = !!zoneOf(zones, name);
    let httpOk = false;
    if (httpReady) {
      // The host name and the interface domain are expected to point here (A/AAAA or CNAME).
      if (name === host || (ctx.cfg.proxy === 'nginx' && name === uiHostname(ctx.db, ctx.cfg).toLowerCase())) httpOk = true;
      else {
        const cname: string[] = await ctx.lookup('CNAME', name).catch(() => []);
        httpOk = cname.some((c) => c.toLowerCase().replace(/\.$/, '') === host);
      }
    }
    const pick = (m: Method): PlannedName => ({ name, method: m });
    if (settings.challenge === 'dns-01') out.push(dnsOk ? pick('dns-01') : { name, method: null, reason: cfError ?? 'zone absente du compte Cloudflare connecté' });
    else if (settings.challenge === 'http-01') out.push(httpOk ? pick('http-01') : { name, method: null, reason: httpReasons(mode, ctx, name === host) });
    else if (dnsOk) out.push(pick('dns-01'));
    else if (httpOk) out.push(pick('http-01'));
    else out.push({ name, method: null, reason: cfError ?? httpReasons(mode, ctx, name === host) });
  }
  const hostPlan = out[0]!;
  if (!hostPlan.method) return { enabled: false, blocked: `${host} ne peut pas être validé : ${hostPlan.reason}.`, names: out };
  return { enabled: true, names: out };
}

function httpReasons(mode: string, ctx: Ctx, isHost: boolean): string {
  if (mode !== 'prod') return 'en mode local, seule la validation DNS par Cloudflare est possible';
  if (!ctx.cfg.acmeHttpPort) return 'le port 80 n’est pas servi par Meelu (validation DNS par Cloudflare nécessaire)';
  return isHost ? 'validation HTTP impossible' : 'le CNAME vers le serveur n’est pas encore publié';
}

/** Why the installed certificate should be replaced, or null when it is fine. */
export function renewalReason(current: CertInfo | null, plan: CertPlan, settings: CertSettings, at = now()): string | null {
  if (!plan.enabled) return null;
  if (!current) return 'aucun certificat installé';
  if (current.source === 'internal') return 'certificat provisoire de la CA interne';
  if (current.source === 'other') return 'certificat d’une autre autorité';
  if (current.source === 'acme-staging' && !settings.staging) return 'certificat de test (staging) à remplacer';
  if (current.source === 'acme' && settings.staging) return null;
  const days = Math.floor((current.notAfter - at) / DAY);
  if (days < RENEW_BEFORE_DAYS) return days < 0 ? 'certificat expiré' : `expire dans ${days} jour(s)`;
  const missing = plan.names.filter((n) => n.method && !current.names.includes(n.name)).map((n) => n.name);
  if (missing.length) return `nouveaux noms à couvrir : ${missing.join(', ')}`;
  return null;
}

// --- Issuance ---------------------------------------------------------------------------

const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForTxt(ctx: Ctx, name: string, value: string): Promise<void> {
  const sleep = ctx.sleep ?? realSleep;
  for (let i = 0; i < 30; i++) {
    const found: string[] = await ctx.lookup('TXT', name).catch(() => []);
    if (found.includes(value)) return;
    await sleep(4000);
  }
  throw new Error(`L'enregistrement ${name} n'est pas visible après 2 minutes`);
}

function accountKey(ctx: Ctx): string {
  const sealed = getSetting(ctx.db, 'acme_account_key');
  if (sealed) return ctx.box.open(sealed);
  const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  setSetting(ctx.db, 'acme_account_key', ctx.box.seal(pem));
  return pem;
}

export interface IssueResult {
  info: CertInfo;
  methods: Record<string, Method>;
  steps: { step: string; ok: boolean; error?: string }[];
}

export async function issueCertificate(ctx: Ctx, plan: CertPlan): Promise<IssueResult> {
  const settings = certSettings(ctx);
  const names = plan.names.filter((n) => n.method);
  const methods = Object.fromEntries(names.map((n) => [n.name, n.method!])) as Record<string, Method>;
  const dirUrl = directoryUrl(settings.staging);
  const accountUrlKey = `acme_account_url_${settings.staging ? 'staging' : 'prod'}`;
  const client = (ctx.acme ?? defaultAcmeFactory)({ directoryUrl: dirUrl, accountKey: accountKey(ctx), accountUrl: getSetting(ctx.db, accountUrlKey) });
  await client.createAccount({ termsOfServiceAgreed: true, ...(settings.email ? { contact: [`mailto:${settings.email}`] } : {}) });
  setSetting(ctx.db, accountUrlKey, client.getAccountUrl());

  const order = await client.createOrder({ identifiers: names.map((n) => ({ type: 'dns' as const, value: n.name })) });
  const authzs = await client.getAuthorizations(order);
  const cleanups: (() => Promise<unknown>)[] = [];
  const cf = cloudflareClient(ctx);
  const zones = names.some((n) => n.method === 'dns-01') && cf ? await cf.listZones() : [];

  try {
    for (const authz of authzs) {
      if (authz.status === 'valid') continue;
      const name = authz.identifier.value.toLowerCase();
      const method = methods[name];
      const challenge = authz.challenges.find((c) => c.type === method);
      if (!method || !challenge) throw new Error(`Aucune validation ${method ?? ''} proposée pour ${name}`);
      const keyAuth = await client.getChallengeKeyAuthorization(challenge);

      if (method === 'http-01') {
        const token = (challenge as { token: string }).token;
        ctx.db.prepare('INSERT OR REPLACE INTO acme_challenges (token, key_authorization, expires_at) VALUES (?, ?, ?)').run(token, keyAuth, now() + 3600);
        cleanups.push(async () => ctx.db.prepare('DELETE FROM acme_challenges WHERE token = ?').run(token));
      } else {
        const zone = zoneOf(zones, name);
        if (!cf || !zone) throw new Error(`Zone Cloudflare introuvable pour ${name}`);
        const recName = `_acme-challenge.${name}`;
        const rec: CfRecord = await cf.createRecord(zone.id, { type: 'TXT', name: recName, content: keyAuth, ttl: 60, comment: ACME_COMMENT });
        cleanups.push(() => cf.deleteAcmeChallenge(zone.id, { ...rec, name: rec.name ?? recName, type: 'TXT', comment: ACME_COMMENT }));
        await waitForTxt(ctx, recName, keyAuth);
      }
      await client.completeChallenge(challenge);
      await client.waitForValidStatus(authz);
    }

    const keyPem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const [, csr] = await acme.crypto.createCsr({ commonName: names[0]!.name, altNames: names.map((n) => n.name) }, keyPem);
    const finalized = await client.finalizeOrder(order, csr);
    const fullchain = normaliseChain(await client.getCertificate(finalized));
    const info = readCertInfo(fullchain);
    // In production the source is read from the issuer; a test CA follows the staging setting.
    if (info.source === 'other') info.source = settings.staging ? 'acme-staging' : 'acme';

    ctx.db
      .prepare(
        `INSERT INTO certificates (names, issuer, source, methods, not_before, not_after, fingerprint, fullchain, private_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(JSON.stringify(info.names), info.issuer, info.source, JSON.stringify(methods), info.notBefore, info.notAfter, info.fingerprint, fullchain, ctx.box.seal(keyPem), now());

    const steps = await installCertificate(ctx, fullchain, keyPem);
    return { info, methods, steps };
  } finally {
    for (const c of cleanups) await c().catch(() => undefined);
  }
}

/** Hands the certificate to meelu-agent, reloads the mail services and the web interface. */
export async function installCertificate(ctx: Ctx, fullchain: string, keyPem: string): Promise<IssueResult['steps']> {
  const steps: IssueResult['steps'] = [];
  const r = await ctx.agent.call({ action: 'install-cert', host: ctx.cfg.hostname, fullchain, key: keyPem });
  steps.push(r.ok ? { step: 'Installation du certificat', ok: true } : { step: 'Installation du certificat', ok: false, error: r.error });
  if (!r.ok) return steps;
  for (const service of ctx.cfg.proxy === 'nginx' ? (['postfix', 'dovecot', 'nginx'] as const) : (['postfix', 'dovecot'] as const)) {
    const s = await ctx.agent.call({ action: 'reload', service });
    steps.push(s.ok ? { step: `Rechargement ${service}`, ok: true } : { step: `Rechargement ${service}`, ok: false, error: s.error });
  }
  ctx.onTlsChange?.(fullchain, keyPem);
  steps.push({ step: 'Interface web', ok: true });
  return steps;
}

// --- MTA-STS ----------------------------------------------------------------------------

/**
 * MTA-STS goes to "enforce" once a publicly trusted certificate covers the host name in
 * production; otherwise it stays in "testing". Each change gets a new policy id, published
 * through Cloudflare when the domain's zone is there.
 */
export async function syncMtaSts(ctx: Ctx, actor: Actor): Promise<'enforce' | 'testing'> {
  const cur = currentCertificate(ctx);
  const host = ctx.cfg.hostname.toLowerCase();
  const enforce = getMode(ctx.db, ctx.cfg.mode) === 'prod' && cur?.source === 'acme' && cur.names.includes(host) && cur.notAfter > now();
  const mode = enforce ? 'enforce' : 'testing';
  if ((getSetting(ctx.db, 'mta_sts_mode') ?? 'testing') === mode) return mode;

  setSetting(ctx.db, 'mta_sts_mode', mode);
  setSetting(ctx.db, 'mta_sts_id', new Date(now() * 1000).toISOString().replace(/[-:]/g, '').slice(0, 15));
  audit(ctx.db, actor, 'mta_sts.mode', mode);

  const cf = cloudflareClient(ctx);
  if (!cf) return mode;
  try {
    const zones = await cf.listZones();
    const domains = ctx.db.prepare('SELECT id, name FROM domains WHERE active = 1').all() as { id: number; name: string }[];
    for (const d of domains) {
      const zone = zoneOf(zones, d.name);
      if (!zone) continue;
      const expected = expectedRecords(d.name, listDkimKeys(ctx.db, d.id), dnsPolicy(ctx)).filter((e) => e.purpose === 'mta-sts' && e.type === 'TXT');
      const plan = planChanges(expected, await cf.listRecords(zone.id));
      // Only an existing policy record is updated: publishing MTA-STS stays the administrator's choice.
      const n = await applyChanges(cf, zone.id, plan.changes.filter((c) => c.action === 'update'));
      if (n) audit(ctx.db, actor, 'dns.cloudflare_applied', `${d.name} (identifiant MTA-STS)`);
    }
  } catch {
    // DNS will show as "different" on the domain page; the administrator can apply it from there.
  }
  return mode;
}

// --- Renewal ----------------------------------------------------------------------------

let running: Promise<RenewOutcome> | null = null;

export interface RenewOutcome {
  action: 'none' | 'skipped' | 'issued' | 'failed' | 'waiting';
  reason?: string;
  error?: string;
  info?: CertInfo;
  steps?: IssueResult['steps'];
}

/**
 * Renews when needed (or always with force). Failures back off: 1 h, 2 h, 4 h… up to 24 h,
 * well under Let's Encrypt's limit of 5 failed validations per name per hour.
 */
export function renewIfNeeded(ctx: Ctx, opts: { force?: boolean; actor?: Actor } = {}): Promise<RenewOutcome> {
  if (running) return running;
  running = doRenew(ctx, opts).finally(() => {
    running = null;
  });
  return running;
}

async function doRenew(ctx: Ctx, opts: { force?: boolean; actor?: Actor }): Promise<RenewOutcome> {
  const actor = opts.actor ?? { label: 'system' };
  const plan = await planCertificate(ctx);
  const settings = certSettings(ctx);
  const current = currentCertificate(ctx);
  const reason = renewalReason(current, plan, settings) ?? (opts.force && plan.enabled ? 'demande manuelle' : null);
  if (!plan.enabled) {
    await syncMtaSts(ctx, actor);
    return { action: 'skipped', reason: plan.blocked };
  }
  if (!reason) {
    await syncMtaSts(ctx, actor);
    return { action: 'none' };
  }
  const state = certState(ctx);
  const t = now();
  if (!opts.force && state.nextAttempt && t < state.nextAttempt) return { action: 'waiting', reason };

  saveState(ctx, { ...state, running: true, lastAttempt: t });
  try {
    const r = await issueCertificate(ctx, plan);
    const failed = r.steps.find((s) => !s.ok);
    if (failed) throw new Error(`${failed.step} : ${failed.error}`);
    saveState(ctx, { lastAttempt: t, lastSuccess: now(), failures: 0 });
    audit(ctx.db, actor, 'cert.issued', `${r.info.names.join(', ')} (${reason})`);
    await syncMtaSts(ctx, actor);
    return { action: 'issued', reason, info: r.info, steps: r.steps };
  } catch (e) {
    const failures = (state.failures ?? 0) + 1;
    const error = (e as Error).message.slice(0, 1000);
    saveState(ctx, { lastAttempt: t, lastSuccess: state.lastSuccess, lastError: error, lastFailure: now(), failures, nextAttempt: t + Math.min(24 * 3600, 3600 * 2 ** (failures - 1)) });
    audit(ctx.db, actor, 'cert.failed', error.slice(0, 200));
    return { action: 'failed', reason, error };
  }
}

/** Checks twice a day; the first check runs a minute after start-up. */
export function startRenewalTimer(ctx: Ctx): NodeJS.Timeout {
  const tick = () => {
    ctx.db.prepare('DELETE FROM acme_challenges WHERE expires_at < ?').run(now());
    renewIfNeeded(ctx).then(
      (r) => r.action !== 'none' && console.log(`Certificat : ${r.action}${r.reason ? ` (${r.reason})` : ''}${r.error ? ` : ${r.error}` : ''}`),
      (e) => console.error('Certificat :', e),
    );
  };
  setTimeout(tick, 60_000).unref();
  return setInterval(tick, 12 * 3600 * 1000).unref();
}

export function certificateHistory(ctx: Ctx, limit = 10) {
  return (
    ctx.db
      .prepare('SELECT id, names, issuer, source, methods, not_before, not_after, fingerprint, created_at FROM certificates ORDER BY id DESC LIMIT ?')
      .all(limit) as { id: number; names: string; issuer: string; source: string; methods: string; not_before: number; not_after: number; fingerprint: string; created_at: number }[]
  ).map((r) => ({
    id: r.id,
    names: JSON.parse(r.names) as string[],
    issuer: r.issuer,
    source: r.source,
    methods: JSON.parse(r.methods) as Record<string, Method>,
    notBefore: r.not_before,
    notAfter: r.not_after,
    fingerprint: r.fingerprint,
    createdAt: r.created_at,
  }));
}
