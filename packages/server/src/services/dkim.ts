import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import type { DB } from '../db/index.js';
import { now } from '../db/index.js';
import type { SecretBox } from '../crypto.js';

export type DkimAlgorithm = 'ed25519' | 'rsa';

export interface DkimKey {
  id: number;
  domainId: number;
  selector: string;
  algorithm: DkimAlgorithm;
  publicKey: string;
  status: 'pending' | 'active' | 'retired';
  createdAt: number;
}

/** Generates a key pair and returns the PEM private key and the base64 value for the DNS p= tag. */
export function generateDkimKey(algorithm: DkimAlgorithm): { privatePem: string; publicB64: string } {
  if (algorithm === 'ed25519') {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    // RFC 8463: p= is the raw 32-byte public key, not the SPKI structure.
    const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    return { privatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), publicB64: raw.toString('base64') };
  }
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicB64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  };
}

/** Selector naming: m<year><a|b|…> for ed25519 and m<year>r<…> for RSA, e.g. m2026a / m2026ra. */
export function nextSelectors(existing: string[], year = new Date().getUTCFullYear()): { ed25519: string; rsa: string } {
  for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
    const ed = `m${year}${letter}`;
    const rsa = `m${year}r${letter}`;
    if (!existing.includes(ed) && !existing.includes(rsa)) return { ed25519: ed, rsa };
  }
  throw new Error('Plus de sélecteur DKIM disponible cette année');
}

const toKey = (r: Record<string, unknown>): DkimKey => ({
  id: r.id as number,
  domainId: r.domain_id as number,
  selector: r.selector as string,
  algorithm: r.algorithm as DkimAlgorithm,
  publicKey: r.public_key as string,
  status: r.status as DkimKey['status'],
  createdAt: r.created_at as number,
});

export function listDkimKeys(db: DB, domainId: number): DkimKey[] {
  return (db.prepare('SELECT * FROM dkim_keys WHERE domain_id = ? ORDER BY id').all(domainId) as Record<string, unknown>[]).map(toKey);
}

/**
 * Creates an ed25519 + RSA pair for a domain. The first pair of a domain is active at once;
 * later pairs start as `pending` so they can be published in DNS before signing switches over.
 */
export function createDkimPair(db: DB, box: SecretBox, domainId: number): DkimKey[] {
  const existing = listDkimKeys(db, domainId);
  const sel = nextSelectors(existing.map((k) => k.selector));
  const status = existing.some((k) => k.status === 'active') ? 'pending' : 'active';
  const insert = db.prepare(
    `INSERT INTO dkim_keys (domain_id, selector, algorithm, private_key, public_key, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    for (const algorithm of ['ed25519', 'rsa'] as const) {
      const { privatePem, publicB64 } = generateDkimKey(algorithm);
      insert.run(domainId, sel[algorithm], algorithm, box.seal(privatePem), publicB64, status, now());
    }
  })();
  return listDkimKeys(db, domainId).filter((k) => k.selector === sel.ed25519 || k.selector === sel.rsa);
}

/** Activates pending keys and retires the previously active ones. */
export function promotePendingKeys(db: DB, domainId: number): number {
  return db.transaction(() => {
    const pending = db.prepare("SELECT COUNT(*) AS n FROM dkim_keys WHERE domain_id = ? AND status = 'pending'").get(domainId) as { n: number };
    if (pending.n === 0) return 0;
    db.prepare("UPDATE dkim_keys SET status = 'retired' WHERE domain_id = ? AND status = 'active'").run(domainId);
    db.prepare("UPDATE dkim_keys SET status = 'active' WHERE domain_id = ? AND status = 'pending'").run(domainId);
    return pending.n;
  })();
}

export function privateKeyPem(db: DB, box: SecretBox, keyId: number): string {
  const row = db.prepare('SELECT private_key FROM dkim_keys WHERE id = ?').get(keyId) as { private_key: string };
  return box.open(row.private_key);
}

/** Sanity check used by tests and on load: the stored public key matches the private one. */
export function publicMatches(privatePem: string, algorithm: DkimAlgorithm, publicB64: string): boolean {
  const pub = createPublicKey(privatePem).export({ format: 'der', type: 'spki' });
  const v = algorithm === 'ed25519' ? pub.subarray(-32) : pub;
  return v.toString('base64') === publicB64;
}

/**
 * Builds the `.env` block a web app needs to sign its own mail with a Meelu DKIM key
 * (DKIM_SELECTOR / DKIM_DOMAIN / DKIM_PASSPHRASE / DKIM_PRIVATE_KEY). Meelu protects keys at rest
 * with its SecretBox rather than a PEM passphrase, so DKIM_PASSPHRASE is empty.
 * The PEM is written on one line with literal `\n`, which dotenv expands inside double quotes.
 */
export function dkimEnvBlock(domain: string, selector: string, privatePem: string): string {
  const oneLine = privatePem.trim().replace(/\r?\n/g, '\\n');
  return [`DKIM_SELECTOR="${selector}"`, `DKIM_DOMAIN="${domain}"`, 'DKIM_PASSPHRASE=""', `DKIM_PRIVATE_KEY="${oneLine}\\n"`].join('\n') + '\n';
}

/** Picks the key to export: an explicit selector, otherwise the active key of the requested algorithm. */
export function pickExportKey(db: DB, domainId: number, algorithm: DkimAlgorithm, selector?: string): DkimKey | undefined {
  const keys = listDkimKeys(db, domainId);
  if (selector) return keys.find((k) => k.selector === selector && k.status !== 'retired');
  return keys.find((k) => k.algorithm === algorithm && k.status === 'active');
}
