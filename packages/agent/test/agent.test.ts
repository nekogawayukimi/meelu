import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { handle, type Env } from '../src/actions.js';
import { Request } from '../src/protocol.js';

function env(runResult = { code: 0, stdout: '', stderr: '' }) {
  const root = mkdtempSync(join(tmpdir(), 'agent-'));
  const stagingDir = join(root, 'staging');
  mkdirSync(join(stagingDir, 'postfix'), { recursive: true });
  const ran: string[][] = [];
  const e: Env = { root, stagingDir, run: async (argv) => (ran.push([...argv]), runResult) };
  return { e, root, stagingDir, ran };
}

const PEM = '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIK0abc==\n-----END PRIVATE KEY-----\n';

describe('protocole', () => {
  it('refuse les actions, noms et chemins hors liste', () => {
    expect(Request.safeParse({ action: 'exec', cmd: 'rm -rf /' }).success).toBe(false);
    expect(Request.safeParse({ action: 'install-config', names: ['../../etc/shadow'] }).success).toBe(false);
    expect(Request.safeParse({ action: 'install-config', names: ['postfix/main.cf'] }).success).toBe(true);
    expect(Request.safeParse({ action: 'reload', service: 'sshd' }).success).toBe(false);
    expect(Request.safeParse({ action: 'write-dkim-key', domain: '../x', selector: 'a', pem: PEM }).success).toBe(false);
    expect(Request.safeParse({ action: 'write-dkim-key', domain: 'example.org', selector: 'a/b', pem: PEM }).success).toBe(false);
    expect(Request.safeParse({ action: 'write-dkim-key', domain: 'example.org', selector: 'm2026a', pem: 'echo hi' }).success).toBe(false);
    expect(Request.safeParse({ action: 'status', extra: 1 }).success).toBe(false);
  });
});

describe('actions', () => {
  it('installe un fichier préparé à son emplacement fixe', async () => {
    const { e, root, stagingDir } = env();
    writeFileSync(join(stagingDir, 'postfix/main.cf'), 'myhostname = x\n');
    const r = await handle(e, { action: 'install-config', names: ['postfix/main.cf'] });
    expect(r.ok).toBe(true);
    expect(readFileSync(join(root, '/etc/postfix/main.cf'), 'utf8')).toBe('myhostname = x\n');
  });

  it('refuse un lien symbolique dans la zone de préparation', async () => {
    const { e, stagingDir, root } = env();
    writeFileSync(join(root, 'secret'), 'x');
    symlinkSync(join(root, 'secret'), join(stagingDir, 'postfix/main.cf'));
    const r = await handle(e, { action: 'install-config', names: ['postfix/main.cf'] });
    expect(r.ok).toBe(false);
    expect(existsSync(join(root, '/etc/postfix/main.cf'))).toBe(false);
  });

  it('écrit les clés DKIM en 0600', async () => {
    const { e, root } = env();
    await handle(e, { action: 'write-dkim-key', domain: 'example.org', selector: 'm2026a', pem: PEM });
    const p = join(root, '/var/lib/rspamd/dkim/example.org.m2026a.key');
    expect(statSync(p).mode & 0o777).toBe(0o600);
  });

  it('ne recharge pas si la vérification échoue', async () => {
    const { e, ran } = env({ code: 1, stdout: '', stderr: 'syntax error' });
    const r = await handle(e, { action: 'reload', service: 'postfix' });
    expect(r).toEqual({ ok: false, error: 'Configuration postfix refusée : syntax error' });
    expect(ran).toEqual([['postfix', 'check']]);
  });

  it('démarre un service arrêté au lieu d’échouer à le recharger', async () => {
    const { e, ran } = env();
    expect(await handle(e, { action: 'reload', service: 'postfix' })).toMatchObject({ ok: true });
    expect(ran).toEqual([['postfix', 'check'], ['systemctl', 'reload-or-restart', 'postfix']]);
  });

  it('teste nginx hors du confinement de l’agent (/run en lecture seule)', async () => {
    const { e, ran } = env();
    await handle(e, { action: 'reload', service: 'nginx' });
    expect(ran[0]).toEqual(['systemd-run', '--quiet', '--wait', '--collect', '--pipe', '--', 'nginx', '-t']);
  });
});

describe('reprise d’un système existant', () => {
  it('garde une copie du fichier d’origine la première fois seulement', async () => {
    const { e, root, stagingDir } = env();
    mkdirSync(join(root, '/etc/postfix'), { recursive: true });
    writeFileSync(join(root, '/etc/postfix/main.cf'), 'relayhost = [old]:25\n');
    writeFileSync(join(stagingDir, 'postfix/main.cf'), '# Généré par Meelu.\nmyhostname = a\n');
    await handle(e, { action: 'install-config', names: ['postfix/main.cf'] });
    writeFileSync(join(stagingDir, 'postfix/main.cf'), '# Généré par Meelu.\nmyhostname = b\n');
    await handle(e, { action: 'install-config', names: ['postfix/main.cf'] });
    expect(readFileSync(join(root, '/etc/postfix/main.cf.meelu-orig'), 'utf8')).toBe('relayhost = [old]:25\n');
    expect(readFileSync(join(root, '/etc/postfix/main.cf'), 'utf8')).toContain('myhostname = b');
  });
});

describe('certificat', () => {
  const dir = mkdtempSync(join(tmpdir(), 'meelu-cert-'));
  const selfSigned = (cn: string, days = 30) => {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', String(days),
      '-subj', `/CN=${cn}`, '-addext', `subjectAltName=DNS:${cn}`, '-keyout', join(dir, `${cn}.key`), '-out', join(dir, `${cn}.pem`)], { stdio: 'ignore' });
    return { cert: readFileSync(join(dir, `${cn}.pem`), 'utf8'), key: readFileSync(join(dir, `${cn}.key`), 'utf8') };
  };

  it('installe un certificat qui correspond à sa clé et au nom', async () => {
    const { e, root } = env();
    const a = selfSigned('mail.example.org');
    const req = Request.parse({ action: 'install-cert', host: 'mail.example.org', fullchain: a.cert, key: a.key });
    expect(await handle(e, req)).toMatchObject({ ok: true });
    const p = join(root, '/etc/meelu/tls/mail.example.org/privkey.pem');
    expect(readFileSync(p, 'utf8')).toBe(a.key);
    expect(statSync(p).mode & 0o777).toBe(0o640);
    expect(existsSync(`${p}.meelu-orig`)).toBe(false);
  });

  it('refuse une clé qui ne va pas avec le certificat, ou un autre nom', async () => {
    const { e } = env();
    const a = selfSigned('mail.example.org');
    const b = selfSigned('autre.example.org');
    expect(await handle(e, Request.parse({ action: 'install-cert', host: 'mail.example.org', fullchain: a.cert, key: b.key }))).toMatchObject({ ok: false });
    expect(await handle(e, Request.parse({ action: 'install-cert', host: 'mail.example.org', fullchain: b.cert, key: b.key }))).toMatchObject({ ok: false });
  });

  it('refuse autre chose que des certificats PEM', () => {
    expect(Request.safeParse({ action: 'install-cert', host: 'mail.example.org', fullchain: 'x', key: 'y' }).success).toBe(false);
  });
});

describe('quotas', () => {
  it('lit l’espace utilisé par boîte depuis doveadm', async () => {
    const { e, ran } = env({ code: 0, stderr: '', stdout: 'Username\tQuota name\tType\tValue\tLimit\t%\nlea@example.org\tUser quota\tSTORAGE\t2048\t5242880\t0\nlea@example.org\tUser quota\tMESSAGE\t12\t-\t0\n' });
    expect(await handle(e, Request.parse({ action: 'quota-usage' }))).toEqual({ ok: true, data: { usage: { 'lea@example.org': 2048 } } });
    expect(ran[0]).toEqual(['doveadm', '-f', 'tab', 'quota', 'get', '-A']);
  });
});

describe('file d’attente et bannissements', () => {
  it('lit la file Postfix en JSON', async () => {
    const line = JSON.stringify({ queue_name: 'deferred', queue_id: 'A1B2C3D4E5', arrival_time: 1, message_size: 900, sender: 'a@b.fr', recipients: [{ address: 'x@y.fr', delay_reason: 'connection timed out' }] });
    const { e } = env({ code: 0, stderr: '', stdout: `${line}\n` });
    expect(await handle(e, Request.parse({ action: 'queue-list' }))).toEqual({
      ok: true,
      data: { items: [{ queue: 'deferred', id: 'A1B2C3D4E5', arrival: 1, size: 900, sender: 'a@b.fr', recipients: [{ address: 'x@y.fr', delay_reason: 'connection timed out' }] }] },
    });
  });

  it('refuse un identifiant de message ou une IP invalides', () => {
    expect(Request.safeParse({ action: 'queue-delete', id: 'ALL' }).success).toBe(false);
    expect(Request.safeParse({ action: 'queue-delete', id: '-d x' }).success).toBe(false);
    expect(Request.safeParse({ action: 'unban', jail: 'sshd', ip: '192.0.2.1' }).success).toBe(false);
    expect(Request.safeParse({ action: 'unban', jail: 'dovecot', ip: '192.0.2.1; rm' }).success).toBe(false);
  });

  it('lit les IP bannies par fail2ban', async () => {
    const { e } = env({ code: 0, stderr: '', stdout: "['192.0.2.1', '2001:db8::1']\n" });
    expect(await handle(e, Request.parse({ action: 'bans' }))).toEqual({ ok: true, data: { bans: { 'postfix-sasl': ['192.0.2.1', '2001:db8::1'], dovecot: ['192.0.2.1', '2001:db8::1'] } } });
  });
});
