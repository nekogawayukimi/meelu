import type { Ctx } from '../app.js';
import { now } from '../db/index.js';
import { HttpError, conflict, notFound } from '../errors.js';
import { splitAddress } from '../validation.js';
import { addressTaken, domainIdOf } from './mail.js';
import { Mailman, MailmanError } from './mailman.js';

/**
 * Mailing lists run by Mailman 3 Core. Meelu keeps which lists exist (Postfix routes their
 * addresses to Mailman from the `mail_list_addresses` view); Mailman keeps members,
 * moderation queues and list settings, read and written through its local REST API.
 */

export const LIST_SUFFIXES = ['', '-bounces', '-confirm', '-join', '-leave', '-owner', '-request', '-subscribe', '-unsubscribe'];

export type ListKind = 'discussion' | 'announce';
export type SubscriptionPolicy = 'open' | 'confirm' | 'moderate' | 'confirm_then_moderate';

export interface ListSettings {
  name: string;
  description: string;
  kind: ListKind;
  subscriptionPolicy: SubscriptionPolicy;
  /** Addresses allowed to post without moderation (announce lists: the only ones). */
  allowedSenders: string[];
  replyToList: boolean;
}

export interface MailingList extends ListSettings {
  id: number;
  address: string;
  domain: string;
  members: number | null;
  createdAt: number;
}

interface Row {
  id: number;
  address: string;
  name: string;
  kind: ListKind;
  domain: string;
  created_at: number;
}

export function mailman(ctx: Ctx): Mailman {
  const m = ctx.cfg.mailman;
  if (!m) throw new HttpError(503, 'lists_unavailable', "Les listes de diffusion ne sont pas activées (Mailman 3 n'est pas configuré)");
  return new Mailman(m.url, m.user, m.password, ctx.fetchImpl);
}

/** Turns Mailman errors into API errors with a useful status. */
export async function mm<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof MailmanError) {
      if (e.status === 404) throw notFound('Élément Mailman');
      if (e.status === 400 || e.status === 409) throw new HttpError(409, 'conflict', e.message);
      throw new HttpError(502, 'mailman', e.message);
    }
    throw e;
  }
}

export function mailmanConfig(s: ListSettings): Record<string, unknown> {
  const discussion = s.kind === 'discussion';
  return {
    display_name: s.name,
    description: s.description,
    subject_prefix: discussion ? `[${s.name}] ` : '',
    subscription_policy: s.subscriptionPolicy,
    // Discussion: members post freely. Announce: everything is held except allowed senders.
    default_member_action: discussion ? 'defer' : 'hold',
    default_nonmember_action: 'hold',
    accept_these_nonmembers: s.allowedSenders,
    reply_goes_to_list: discussion && s.replyToList ? 'point_to_list' : 'no_munging',
    // From: is rewritten for senders whose domain publishes a strict DMARC policy.
    dmarc_mitigate_action: 'munge_from',
    // No web archive (no HyperKitty): Meelu does not provide client features.
    archive_policy: 'never',
    advertised: false,
  };
}

function settingsFrom(row: Row, cfg: Record<string, unknown> | undefined): ListSettings {
  return {
    name: row.name,
    kind: row.kind,
    description: String(cfg?.description ?? ''),
    subscriptionPolicy: (cfg?.subscription_policy as SubscriptionPolicy) ?? 'confirm',
    allowedSenders: (cfg?.accept_these_nonmembers as string[] | undefined) ?? [],
    replyToList: cfg?.reply_goes_to_list === 'point_to_list',
  };
}

const SELECT = 'SELECT l.id, l.address, l.name, l.kind, d.name AS domain, l.created_at FROM lists l JOIN domains d ON d.id = l.domain_id';

function rowOf(ctx: Ctx, address: string): Row {
  const r = ctx.db.prepare(`${SELECT} WHERE l.address = ?`).get(address) as Row | undefined;
  if (!r) throw notFound('Liste');
  return r;
}

export async function listLists(ctx: Ctx, domain?: string): Promise<MailingList[]> {
  const rows = (domain ? ctx.db.prepare(`${SELECT} WHERE d.name = ? ORDER BY l.address`).all(domain) : ctx.db.prepare(`${SELECT} ORDER BY l.address`).all()) as Row[];
  const m = rows.length ? mailman(ctx) : undefined;
  return Promise.all(
    rows.map(async (r) => {
      // A Mailman outage still lists what exists, without counts and settings.
      const [info, cfg] = await Promise.all([m!.getList(r.address).catch(() => undefined), m!.getConfig(r.address).catch(() => undefined)]);
      return { id: r.id, address: r.address, domain: r.domain, createdAt: r.created_at, members: info?.member_count ?? null, ...settingsFrom(r, cfg) };
    }),
  );
}

export async function getList(ctx: Ctx, address: string): Promise<MailingList> {
  const r = rowOf(ctx, address);
  const m = mailman(ctx);
  const [info, cfg] = await mm(() => Promise.all([m.getList(address), m.getConfig(address)]));
  return { id: r.id, address: r.address, domain: r.domain, createdAt: r.created_at, members: info.member_count, ...settingsFrom(r, cfg) };
}

export async function createList(ctx: Ctx, address: string, s: ListSettings, owners: string[]): Promise<MailingList> {
  const { local, domain } = splitAddress(address);
  const domainId = domainIdOf(ctx.db, address);
  if (local.includes('+')) throw new HttpError(400, 'bad_request', 'Le nom d’une liste ne peut pas contenir « + »');
  const taken = LIST_SUFFIXES.map((sfx) => `${local}${sfx}@${domain}`).filter((a) => addressTaken(ctx.db, a));
  if (taken.length) throw conflict(`Adresse déjà utilisée : ${taken.join(', ')}`);

  const m = mailman(ctx);
  await mm(() => m.ensureDomain(domain));
  await mm(() => m.createList(address));
  try {
    await mm(() => m.patchConfig(address, mailmanConfig(s)));
    for (const o of owners) await mm(() => m.subscribe(address, o, { role: 'owner' }));
  } catch (e) {
    await m.deleteList(address).catch(() => undefined);
    throw e;
  }
  ctx.db.prepare('INSERT INTO lists (domain_id, local_part, address, name, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(domainId, local, address, s.name, s.kind, now());
  return getList(ctx, address);
}

export async function updateList(ctx: Ctx, address: string, patch: Partial<ListSettings>): Promise<MailingList> {
  const current = await getList(ctx, address);
  const next: ListSettings = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  await mm(() => mailman(ctx).patchConfig(address, mailmanConfig(next)));
  ctx.db.prepare('UPDATE lists SET name = ?, kind = ? WHERE address = ?').run(next.name, next.kind, address);
  return getList(ctx, address);
}

export async function deleteList(ctx: Ctx, address: string): Promise<void> {
  rowOf(ctx, address);
  // Mailman first: if it fails, the list keeps working and can be deleted again.
  await mm(() => mailman(ctx).deleteList(address));
  ctx.db.prepare('DELETE FROM lists WHERE address = ?').run(address);
}

export function assertList(ctx: Ctx, address: string): void {
  rowOf(ctx, address);
}
