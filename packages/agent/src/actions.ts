import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs, constants } from 'node:fs';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { Request, Response } from './protocol.js';
import { TARGETS, SERVICES, STATUS_UNITS, DKIM_DIR, DKIM_OWNER, TLS_DIR, TLS_OWNER, JAILS } from './targets.js';

const pexec = promisify(execFile);

export interface Env {
  /** Directory where meelu-core stages generated files. */
  stagingDir: string;
  /** Prefix for every absolute path (tests use a temporary directory; "" in production). */
  root: string;
  /** Runs a fixed command line, never through a shell. */
  run(argv: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Resolves user/group names to ids; returns undefined when chown should be skipped (tests). */
  ids?(owner: string, group: string): Promise<{ uid: number; gid: number } | undefined>;
}

export const MAX_FILE = 1024 * 1024;

export const systemRun: Env['run'] = async (argv) => {
  try {
    const { stdout, stderr } = await pexec(argv[0]!, argv.slice(1), { timeout: 60_000, env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string; message: string };
    return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message };
  }
};

export async function systemIds(owner: string, group: string) {
  const u = await systemRun(['id', '-u', owner]);
  const g = await systemRun(['getent', 'group', group]);
  if (u.code !== 0 || g.code !== 0) throw new Error(`Utilisateur ou groupe inconnu : ${owner}:${group}`);
  return { uid: Number(u.stdout.trim()), gid: Number(g.stdout.split(':')[2]) };
}

/** Writes a file atomically (temp file + rename) with the given mode and ownership. */
async function atomicWrite(
  env: Env,
  path: string,
  content: Buffer | string,
  t: { owner: string; group: string; mode: number },
  opts: { backup?: boolean; dirMode?: number } = {},
) {
  const full = env.root + path;
  await fs.mkdir(dirname(full), { recursive: true, mode: opts.dirMode ?? 0o755 });
  // The first time Meelu replaces a file it did not write, the original is kept next to it.
  const orig = `${full}.meelu-orig`;
  const current = opts.backup === false ? undefined : await fs.readFile(full, 'utf8').catch(() => undefined);
  if (current !== undefined && !current.includes('Généré par Meelu') && !(await fs.stat(orig).catch(() => undefined))) {
    await fs.copyFile(full, orig);
    await fs.chmod(orig, 0o600);
  }
  const tmp = `${full}.meelu-tmp`;
  await fs.writeFile(tmp, content, { mode: t.mode, flag: 'w' });
  await fs.chmod(tmp, t.mode);
  const ids = await env.ids?.(t.owner, t.group);
  if (ids) await fs.chown(tmp, ids.uid, ids.gid);
  await fs.rename(tmp, full);
}

export async function handle(env: Env, req: Request): Promise<Response> {
  switch (req.action) {
    case 'status': {
      const services: Record<string, string> = {};
      for (const unit of STATUS_UNITS) {
        const r = await env.run(['systemctl', 'is-active', unit]);
        services[unit] = r.stdout.trim() || 'unknown';
      }
      return { ok: true, data: { services } };
    }

    case 'quota-usage': {
      // Storage used per mailbox, in KiB, as reported by Dovecot.
      const r = await env.run(['doveadm', '-f', 'tab', 'quota', 'get', '-A']);
      if (r.code !== 0) return { ok: false, error: `doveadm : ${(r.stderr || r.stdout).trim().slice(0, 500)}` };
      const usage: Record<string, number> = {};
      const lines = r.stdout.trim().split('\n');
      const head = (lines.shift() ?? '').toLowerCase().split('\t');
      const iu = head.indexOf('username'), it = head.indexOf('type'), iv = head.indexOf('value');
      for (const line of lines) {
        const c = line.split('\t');
        if (iu < 0 || it < 0 || iv < 0 || c[it] !== 'STORAGE') continue;
        usage[c[iu]!] = (usage[c[iu]!] ?? 0) + Number(c[iv]) || 0;
      }
      return { ok: true, data: { usage } };
    }

    case 'queue-list': {
      const r = await env.run(['postqueue', '-j']);
      if (r.code !== 0) return { ok: false, error: `postqueue : ${r.stderr.trim().slice(0, 500)}` };
      const items = r.stdout
        .split('\n')
        .filter(Boolean)
        .slice(0, 1000)
        .map((l) => {
          const j = JSON.parse(l) as { queue_name: string; queue_id: string; arrival_time: number; message_size: number; sender: string; recipients: { address: string; delay_reason?: string }[] };
          return { queue: j.queue_name, id: j.queue_id, arrival: j.arrival_time, size: j.message_size, sender: j.sender, recipients: j.recipients };
        });
      return { ok: true, data: { items } };
    }

    case 'queue-flush': {
      const r = await env.run(['postqueue', '-f']);
      return r.code === 0 ? { ok: true } : { ok: false, error: `postqueue : ${r.stderr.trim().slice(0, 500)}` };
    }

    case 'queue-delete': {
      const r = await env.run(['postsuper', '-d', req.id]);
      return r.code === 0 ? { ok: true } : { ok: false, error: `postsuper : ${r.stderr.trim().slice(0, 500)}` };
    }

    case 'bans': {
      const bans: Record<string, string[]> = {};
      for (const jail of JAILS) {
        const r = await env.run(['fail2ban-client', 'get', jail, 'banned']);
        // Output is a Python list: ['192.0.2.1', '2001:db8::1']
        bans[jail] = r.code === 0 ? [...r.stdout.matchAll(/'([0-9a-fA-F:.]+)'/g)].map((m) => m[1]!) : [];
      }
      return { ok: true, data: { bans } };
    }

    case 'unban': {
      const r = await env.run(['fail2ban-client', 'set', req.jail, 'unbanip', req.ip]);
      return r.code === 0 ? { ok: true } : { ok: false, error: `fail2ban : ${(r.stderr || r.stdout).trim().slice(0, 500)}` };
    }

    case 'install-config': {
      // Read and check every file first, so a bad file installs nothing.
      const staged: [string, Buffer][] = [];
      for (const name of req.names) {
        const src = join(env.stagingDir, name);
        const st = await fs.lstat(src).catch(() => undefined);
        if (!st || !st.isFile()) return { ok: false, error: `Fichier préparé absent ou invalide : ${name}` };
        if (st.size > MAX_FILE) return { ok: false, error: `Fichier trop volumineux : ${name}` };
        const fh = await fs.open(src, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          staged.push([name, await fh.readFile()]);
        } finally {
          await fh.close();
        }
      }
      for (const [name, content] of staged) await atomicWrite(env, TARGETS[name]!.path, content, TARGETS[name]!);
      return { ok: true, data: { installed: staged.map(([n]) => n) } };
    }

    case 'write-dkim-key': {
      await atomicWrite(env, `${DKIM_DIR}/${req.domain}.${req.selector}.key`, req.pem, DKIM_OWNER);
      return { ok: true };
    }

    case 'install-cert': {
      // The certificate must match its key, name this host and still be valid: a bad pair would stop mail.
      let cert: X509Certificate;
      try {
        cert = new X509Certificate(req.fullchain);
        if (!cert.checkPrivateKey(createPrivateKey(req.key))) return { ok: false, error: 'Le certificat ne correspond pas à la clé' };
      } catch {
        return { ok: false, error: 'Certificat ou clé illisible' };
      }
      if (!cert.checkHost(req.host)) return { ok: false, error: `Le certificat ne couvre pas ${req.host}` };
      if (Date.parse(cert.validTo) <= Date.now()) return { ok: false, error: 'Le certificat a expiré' };
      const dir = `${TLS_DIR}/${req.host}`;
      // Previous key and certificate are kept once, to roll back by hand if needed.
      for (const f of ['privkey.pem', 'fullchain.pem']) {
        await fs.copyFile(`${env.root}${dir}/${f}`, `${env.root}${dir}/${f}.previous`).catch(() => undefined);
        await fs.chmod(`${env.root}${dir}/${f}.previous`, 0o600).catch(() => undefined);
      }
      await atomicWrite(env, `${dir}/privkey.pem`, req.key, TLS_OWNER, { backup: false, dirMode: 0o750 });
      await atomicWrite(env, `${dir}/fullchain.pem`, req.fullchain, TLS_OWNER, { backup: false, dirMode: 0o750 });
      return { ok: true, data: { notAfter: cert.validTo, fingerprint: cert.fingerprint256 } };
    }

    case 'remove-dkim-key': {
      await fs.rm(`${env.root}${DKIM_DIR}/${req.domain}.${req.selector}.key`, { force: true });
      return { ok: true };
    }

    case 'reload': {
      const s = SERVICES[req.service];
      const check = await env.run(s.check);
      if (check.code !== 0) return { ok: false, error: `Configuration ${req.service} refusée : ${(check.stderr || check.stdout).trim().slice(0, 2000)}` };
      const r = await env.run(s.reload);
      if (r.code !== 0) return { ok: false, error: `Rechargement de ${req.service} impossible : ${r.stderr.trim().slice(0, 2000)}` };
      return { ok: true };
    }
  }
}
