import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import type { Ctx } from '../app.js';

/**
 * Encrypted backup of what Meelu cannot rebuild: the database (domains, mailboxes, aliases,
 * lists, keys, settings, audit log) and the secret key that unseals DKIM keys and tokens.
 * Messages in /var/vmail and Mailman's own data are not included.
 *
 * Format: "MEELUBK1" | salt (16) | iv (12) | tag (16) | AES-256-GCM(gzip(JSON)), key = scrypt(passphrase).
 */
const MAGIC = Buffer.from('MEELUBK1');
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export interface BackupContent {
  version: 1;
  createdAt: number;
  hostname: string;
  secretKey: string;
  db: string;
}

function keyFrom(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase.normalize('NFC'), salt, 32, SCRYPT);
}

export function encryptBackup(content: BackupContent, passphrase: string): Buffer {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keyFrom(passphrase, salt), iv);
  c.setAAD(MAGIC);
  const body = Buffer.concat([c.update(gzipSync(JSON.stringify(content))), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), body]);
}

export function decryptBackup(file: Buffer, passphrase: string): BackupContent {
  if (file.length < 52 || !file.subarray(0, 8).equals(MAGIC)) throw new Error("Ce fichier n'est pas une sauvegarde Meelu");
  const salt = file.subarray(8, 24);
  const iv = file.subarray(24, 36);
  const tag = file.subarray(36, 52);
  const d = createDecipheriv('aes-256-gcm', keyFrom(passphrase, salt), iv);
  d.setAAD(MAGIC);
  d.setAuthTag(tag);
  let plain: Buffer;
  try {
    plain = Buffer.concat([d.update(file.subarray(52)), d.final()]);
  } catch {
    throw new Error('Phrase de passe incorrecte ou fichier abîmé');
  }
  const content = JSON.parse(gunzipSync(plain).toString('utf8')) as BackupContent;
  if (content.version !== 1) throw new Error('Version de sauvegarde inconnue');
  return content;
}

export function createBackup(ctx: Ctx, passphrase: string): Buffer {
  return encryptBackup(
    {
      version: 1,
      createdAt: Math.floor(Date.now() / 1000),
      hostname: ctx.cfg.hostname,
      secretKey: readFileSync(ctx.cfg.secretKeyPath, 'utf8').trim(),
      db: ctx.db.serialize().toString('base64'),
    },
    passphrase,
  );
}
