import { mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type { DB } from '../db/index.js';
import type { Config } from '../config.js';
import type { SecretBox } from '../crypto.js';
import type { Agent } from '../agentClient.js';
import { generateAll } from '../configgen/index.js';
import { getMode, getSetting } from '../settings.js';
import { privateKeyPem } from './dkim.js';

export interface ApplyResult {
  ok: boolean;
  steps: { step: string; ok: boolean; error?: string }[];
}

function relayAuth(db: DB, box: SecretBox): { user: string; password: string } | undefined {
  const user = getSetting(db, 'relay_user');
  const sealed = getSetting(db, 'relay_password');
  return user && sealed ? { user, password: box.open(sealed) } : undefined;
}

/** Domain of the interface published by nginx: the mail host name unless one was chosen. */
export function uiHostname(db: DB, cfg: Config): string {
  return getSetting(db, 'ui_hostname') ?? cfg.hostname;
}

function proxyInput(db: DB, cfg: Config) {
  const domains = db.prepare('SELECT name FROM domains WHERE active = 1 ORDER BY name').all() as { name: string }[];
  return {
    uiHostname: uiHostname(db, cfg),
    mtaStsHosts: domains.map((d) => `mta-sts.${d.name}`),
    upstreamPort: cfg.listenPort,
    acmePort: cfg.acmeHttpPort,
  };
}

export function settingsList(db: DB, key: string): string[] {
  const v = getSetting(db, key);
  return v ? (JSON.parse(v) as string[]) : [];
}

/**
 * Regenerates every managed configuration file, stages it, then asks meelu-agent to
 * install the files, write DKIM keys and reload the services. Mailbox and alias changes
 * do not need this: Postfix and Dovecot read them from the database directly.
 */
export async function applyMailConfig(db: DB, cfg: Config, box: SecretBox, agent: Agent): Promise<ApplyResult> {
  const keys = db
    .prepare(
      `SELECT k.id, k.selector, d.name AS domain FROM dkim_keys k JOIN domains d ON d.id = k.domain_id
       WHERE k.status = 'active' AND d.active = 1 ORDER BY d.name, k.selector`,
    )
    .all() as { id: number; selector: string; domain: string }[];

  const files = generateAll({
    hostname: cfg.hostname,
    heloName: getSetting(db, 'helo_name'),
    mode: getMode(db, cfg.mode),
    dbPath: cfg.dbPath,
    lanNetworks: settingsList(db, 'lan_networks'),
    sshPort: Number(getSetting(db, 'ssh_port') ?? 22),
    webPort: cfg.proxy === 'nginx' ? undefined : cfg.listenPort,
    proxy: cfg.proxy === 'nginx' ? proxyInput(db, cfg) : undefined,
    relayHost: getSetting(db, 'relay_host'),
    relayAuth: relayAuth(db, box),
    dovecotVersion: getSetting(db, 'dovecot_version') === '2.4' ? '2.4' : '2.3',
    dkim: keys.map((k) => ({ domain: k.domain, selector: k.selector })),
  });

  // When the administrator manages the firewall (ufw, firewalld…), Meelu leaves it alone.
  const manageFirewall = getSetting(db, 'firewall') !== 'none';
  if (!manageFirewall) delete files['nftables/meelu.nft'];

  for (const [name, content] of Object.entries(files)) {
    const target = join(cfg.stagingDir, name);
    mkdirSync(dirname(target), { recursive: true, mode: 0o750 });
    writeFileSync(`${target}.tmp`, content, { mode: 0o640 });
    renameSync(`${target}.tmp`, target);
  }

  const steps: ApplyResult['steps'] = [];
  const run = async (step: string, req: Parameters<Agent['call']>[0]) => {
    const r = await agent.call(req);
    steps.push(r.ok ? { step, ok: true } : { step, ok: false, error: r.error });
    return r.ok;
  };

  for (const k of keys) {
    await run(`DKIM ${k.selector}._domainkey.${k.domain}`, {
      action: 'write-dkim-key',
      domain: k.domain,
      selector: k.selector,
      pem: privateKeyPem(db, box, k.id),
    });
  }
  const installed = await run('Installation des fichiers', { action: 'install-config', names: Object.keys(files) });
  // The relay password does not stay in the staging area once installed.
  rmSync(join(cfg.stagingDir, 'postfix/relay-password'), { force: true });
  if (installed) {
    const services = (['nftables', 'rspamd', 'dovecot', 'postfix', 'nginx'] as const).filter(
      (s) => (manageFirewall || s !== 'nftables') && (cfg.proxy === 'nginx' || s !== 'nginx'),
    );
    for (const service of services) await run(`Rechargement ${service}`, { action: 'reload', service });
  }
  return { ok: steps.every((s) => s.ok), steps };
}
