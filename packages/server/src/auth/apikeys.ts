import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import type { DB } from '../db/index.js';
import { now } from '../db/index.js';
import { randomToken, sha256, safeEqual } from '../crypto.js';

export const SCOPES = [
  'domains:read',
  'domains:write',
  'mailboxes:read',
  'mailboxes:write',
  'aliases:read',
  'aliases:write',
  'lists:read',
  'lists:write',
  'dns:read',
  'dns:write',
  'stats:read',
] as const;
export const Scope = z.enum(SCOPES);
export type Scope = z.infer<typeof Scope>;

export const Cidr = z.string().refine((s) => {
  try {
    if (s.includes('/')) ipaddr.parseCIDR(s);
    else ipaddr.parse(s);
    return true;
  } catch {
    return false;
  }
}, 'Adresse IP ou plage CIDR invalide');

export interface ApiKeyRow {
  id: number;
  name: string;
  prefix: string;
  key_hash: string;
  scopes: string;
  allowed_ips: string;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

export interface ApiKeyPublic {
  id: number;
  name: string;
  prefix: string;
  scopes: Scope[];
  allowedIps: string[];
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  createdAt: number;
}

export const toPublic = (r: ApiKeyRow): ApiKeyPublic => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  scopes: JSON.parse(r.scopes),
  allowedIps: JSON.parse(r.allowed_ips),
  expiresAt: r.expires_at,
  lastUsedAt: r.last_used_at,
  revokedAt: r.revoked_at,
  createdAt: r.created_at,
});

/**
 * Keys look like `mlk_<prefix>_<secret>`. Only a SHA-256 of the full key is stored:
 * the secret carries 256 bits of entropy, so a slow hash adds nothing here.
 */
export function createApiKey(
  db: DB,
  input: { name: string; scopes: Scope[]; allowedIps: string[]; expiresAt: number | null },
): { key: string; record: ApiKeyPublic } {
  const prefix = randomToken(6).replace(/[-_]/g, 'x').slice(0, 8);
  const key = `mlk_${prefix}_${randomToken(32)}`;
  const info = db
    .prepare(
      `INSERT INTO api_keys (name, prefix, key_hash, scopes, allowed_ips, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(input.name, prefix, sha256(key), JSON.stringify(input.scopes), JSON.stringify(input.allowedIps), input.expiresAt, now());
  const row = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(info.lastInsertRowid) as ApiKeyRow;
  return { key, record: toPublic(row) };
}

export function ipAllowed(ip: string | undefined, allowed: string[]): boolean {
  if (allowed.length === 0) return true;
  if (!ip) return false;
  let addr: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    addr = ipaddr.process(ip);
  } catch {
    return false;
  }
  return allowed.some((entry) => {
    try {
      const [net, bits] = entry.includes('/') ? ipaddr.parseCIDR(entry) : (() => {
        const a = ipaddr.process(entry);
        return [a, a.kind() === 'ipv4' ? 32 : 128] as const;
      })();
      const n = net.kind() === 'ipv6' && (net as ipaddr.IPv6).isIPv4MappedAddress() ? (net as ipaddr.IPv6).toIPv4Address() : net;
      return n.kind() === addr.kind() && addr.match(n as never, bits);
    } catch {
      return false;
    }
  });
}

export type ApiKeyCheck =
  | { ok: true; key: ApiKeyPublic }
  | { ok: false; reason: 'malformed' | 'unknown' | 'revoked' | 'expired' | 'ip' };

export function verifyApiKey(db: DB, presented: string, ip: string | undefined): ApiKeyCheck {
  const m = /^mlk_([A-Za-z0-9]{8})_[A-Za-z0-9_-]{43}$/.exec(presented);
  if (!m) return { ok: false, reason: 'malformed' };
  const row = db.prepare('SELECT * FROM api_keys WHERE prefix = ?').get(m[1]) as ApiKeyRow | undefined;
  if (!row || !safeEqual(row.key_hash, sha256(presented))) return { ok: false, reason: 'unknown' };
  if (row.revoked_at) return { ok: false, reason: 'revoked' };
  if (row.expires_at && row.expires_at < now()) return { ok: false, reason: 'expired' };
  const pub = toPublic(row);
  if (!ipAllowed(ip, pub.allowedIps)) return { ok: false, reason: 'ip' };
  db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now(), row.id);
  return { ok: true, key: pub };
}
