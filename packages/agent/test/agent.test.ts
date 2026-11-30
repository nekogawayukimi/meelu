import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
