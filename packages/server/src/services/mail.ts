import type { DB } from '../db/index.js';
import { now } from '../db/index.js';
import type { SecretBox } from '../crypto.js';
import { conflict, notFound, badRequest } from '../errors.js';
import { hashPassword } from '../auth/passwords.js';
import { createDkimPair } from './dkim.js';
import { splitAddress } from '../validation.js';

export interface Domain {
  id: number;
  name: string;
  active: boolean;
  createdAt: number;
  mailboxes: number;
  aliases: number;
}

export function listDomains(db: DB): Domain[] {
  return (
    db
      .prepare(
        `SELECT d.*, (SELECT COUNT(*) FROM mailboxes m WHERE m.domain_id = d.id) AS mailboxes,
                     (SELECT COUNT(*) FROM aliases a WHERE a.domain_id = d.id) AS aliases
         FROM domains d ORDER BY d.name`,
      )
      .all() as Record<string, number | string>[]
  ).map((r) => ({
    id: r.id as number,
    name: r.name as string,
    active: r.active === 1,
    createdAt: r.created_at as number,
    mailboxes: r.mailboxes as number,
    aliases: r.aliases as number,
  }));
}

export function getDomain(db: DB, name: string): Domain {
  const d = listDomains(db).find((x) => x.name === name);
  if (!d) throw notFound('Domaine');
  return d;
}

export function createDomain(db: DB, box: SecretBox, name: string): Domain {
  if (db.prepare('SELECT 1 FROM domains WHERE name = ?').get(name)) throw conflict('Ce domaine existe déjà');
  db.transaction(() => {
    const info = db.prepare('INSERT INTO domains (name, created_at) VALUES (?, ?)').run(name, now());
    createDkimPair(db, box, Number(info.lastInsertRowid));
  })();
  return getDomain(db, name);
}

export function deleteDomain(db: DB, name: string): void {
  if (db.prepare('SELECT 1 FROM lists l JOIN domains d ON d.id = l.domain_id WHERE d.name = ?').get(name)) {
    throw conflict('Ce domaine porte des listes de diffusion : supprimez-les d’abord');
  }
  const r = db.prepare('DELETE FROM domains WHERE name = ?').run(name);
  if (r.changes === 0) throw notFound('Domaine');
}

export function domainIdOf(db: DB, address: string): number {
  const { domain } = splitAddress(address);
  const row = db.prepare('SELECT id FROM domains WHERE name = ?').get(domain) as { id: number } | undefined;
  if (!row) throw badRequest(`Le domaine ${domain} n'est pas géré par ce serveur`);
  return row.id;
}

export interface Mailbox {
  id: number;
  address: string;
  name: string;
  quotaMb: number;
  sendOnly: boolean;
  active: boolean;
  createdAt: number;
}

const toMailbox = (r: Record<string, unknown>): Mailbox => ({
  id: r.id as number,
  address: r.address as string,
  name: r.name as string,
  quotaMb: r.quota_mb as number,
  sendOnly: r.send_only === 1,
  active: r.active === 1,
  createdAt: r.created_at as number,
});

export function listMailboxes(db: DB, domain?: string): Mailbox[] {
  const rows = domain
    ? db.prepare('SELECT m.* FROM mailboxes m JOIN domains d ON d.id = m.domain_id WHERE d.name = ? ORDER BY m.address').all(domain)
    : db.prepare('SELECT * FROM mailboxes ORDER BY address').all();
  return (rows as Record<string, unknown>[]).map(toMailbox);
}

export function getMailbox(db: DB, address: string): Mailbox {
  const r = db.prepare('SELECT * FROM mailboxes WHERE address = ?').get(address) as Record<string, unknown> | undefined;
  if (!r) throw notFound('Boîte');
  return toMailbox(r);
}

export function addressTaken(db: DB, address: string): boolean {
  return !!(
    db.prepare('SELECT 1 FROM mailboxes WHERE address = ?').get(address) ??
    db.prepare('SELECT 1 FROM aliases WHERE source = ?').get(address) ??
    db.prepare('SELECT 1 FROM mail_list_addresses WHERE address = ?').get(address)
  );
}

export async function createMailbox(
  db: DB,
  input: { address: string; name: string; password: string; quotaMb: number; sendOnly: boolean },
): Promise<Mailbox> {
  const domainId = domainIdOf(db, input.address);
  if (addressTaken(db, input.address)) throw conflict('Cette adresse est déjà utilisée');
  const hash = await hashPassword(input.password);
  db.prepare(
    `INSERT INTO mailboxes (domain_id, local_part, address, name, password_hash, quota_mb, send_only, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(domainId, splitAddress(input.address).local, input.address, input.name, hash, input.quotaMb, input.sendOnly ? 1 : 0, now());
  return getMailbox(db, input.address);
}

export async function updateMailbox(
  db: DB,
  address: string,
  patch: { name?: string | undefined; password?: string | undefined; quotaMb?: number | undefined; active?: boolean | undefined; sendOnly?: boolean | undefined },
): Promise<Mailbox> {
  getMailbox(db, address);
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (patch.name !== undefined) (sets.push('name = ?'), vals.push(patch.name));
  if (patch.quotaMb !== undefined) (sets.push('quota_mb = ?'), vals.push(patch.quotaMb));
  if (patch.active !== undefined) (sets.push('active = ?'), vals.push(patch.active ? 1 : 0));
  if (patch.sendOnly !== undefined) (sets.push('send_only = ?'), vals.push(patch.sendOnly ? 1 : 0));
  if (patch.password !== undefined) (sets.push('password_hash = ?'), vals.push(await hashPassword(patch.password)));
  if (sets.length) db.prepare(`UPDATE mailboxes SET ${sets.join(', ')} WHERE address = ?`).run(...vals, address);
  return getMailbox(db, address);
}

export function deleteMailbox(db: DB, address: string): void {
  if (db.prepare('DELETE FROM mailboxes WHERE address = ?').run(address).changes === 0) throw notFound('Boîte');
}

export interface Alias {
  id: number;
  source: string;
  destinations: string[];
  active: boolean;
  catchAll: boolean;
  createdAt: number;
}

const toAlias = (r: Record<string, unknown>): Alias => ({
  id: r.id as number,
  source: r.source as string,
  destinations: (r.destinations as string).split(','),
  active: r.active === 1,
  catchAll: (r.source as string).startsWith('@'),
  createdAt: r.created_at as number,
});

export function listAliases(db: DB, domain?: string): Alias[] {
  const rows = domain
    ? db.prepare('SELECT a.* FROM aliases a JOIN domains d ON d.id = a.domain_id WHERE d.name = ? ORDER BY a.source').all(domain)
    : db.prepare('SELECT * FROM aliases ORDER BY source').all();
  return (rows as Record<string, unknown>[]).map(toAlias);
}

export function getAlias(db: DB, source: string): Alias {
  const r = db.prepare('SELECT * FROM aliases WHERE source = ?').get(source) as Record<string, unknown> | undefined;
  if (!r) throw notFound('Alias');
  return toAlias(r);
}

/** `source` is a full address, or `@domain` for a catch-all. */
export function createAlias(db: DB, input: { source: string; destinations: string[] }): Alias {
  const domain = input.source.startsWith('@') ? input.source.slice(1) : splitAddress(input.source).domain;
  const domainId = domainIdOf(db, `x@${domain}`);
  if (addressTaken(db, input.source)) throw conflict('Cette adresse est déjà utilisée');
  const dests = [...new Set(input.destinations)];
  if (dests.includes(input.source)) throw badRequest('Un alias ne peut pas pointer vers lui-même');
  db.prepare('INSERT INTO aliases (domain_id, source, destinations, created_at) VALUES (?, ?, ?, ?)').run(domainId, input.source, dests.join(','), now());
  return getAlias(db, input.source);
}

export function updateAlias(db: DB, source: string, patch: { destinations?: string[] | undefined; active?: boolean | undefined }): Alias {
  getAlias(db, source);
  if (patch.destinations) {
    const dests = [...new Set(patch.destinations)];
    if (dests.includes(source)) throw badRequest('Un alias ne peut pas pointer vers lui-même');
    db.prepare('UPDATE aliases SET destinations = ? WHERE source = ?').run(dests.join(','), source);
  }
  if (patch.active !== undefined) db.prepare('UPDATE aliases SET active = ? WHERE source = ?').run(patch.active ? 1 : 0, source);
  return getAlias(db, source);
}

export function deleteAlias(db: DB, source: string): void {
  if (db.prepare('DELETE FROM aliases WHERE source = ?').run(source).changes === 0) throw notFound('Alias');
}

export function stats(db: DB) {
  const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  return {
    domains: one('SELECT COUNT(*) AS n FROM domains'),
    mailboxes: one('SELECT COUNT(*) AS n FROM mailboxes'),
    aliases: one('SELECT COUNT(*) AS n FROM aliases'),
    lists: one('SELECT COUNT(*) AS n FROM lists'),
    apiKeys: one('SELECT COUNT(*) AS n FROM api_keys WHERE revoked_at IS NULL'),
  };
}
