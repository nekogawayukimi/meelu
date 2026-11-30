/**
 * Every file the agent may install, with its fixed destination and permissions.
 * The server only ever names a file; it can never choose a path. Keep in sync with
 * packages/server/src/configgen/index.ts (a server test checks both lists match).
 */
export interface Target {
  path: string;
  owner: string;
  group: string;
  mode: number;
}

export const TARGETS: Record<string, Target> = {
  'postfix/main.cf': { path: '/etc/postfix/main.cf', owner: 'root', group: 'root', mode: 0o644 },
  'postfix/master.cf': { path: '/etc/postfix/master.cf', owner: 'root', group: 'root', mode: 0o644 },
  'postfix/domains.cf': { path: '/etc/postfix/meelu/domains.cf', owner: 'root', group: 'postfix', mode: 0o640 },
  'postfix/mailboxes.cf': { path: '/etc/postfix/meelu/mailboxes.cf', owner: 'root', group: 'postfix', mode: 0o640 },
  'postfix/aliases.cf': { path: '/etc/postfix/meelu/aliases.cf', owner: 'root', group: 'postfix', mode: 0o640 },
  'postfix/sender-logins.cf': { path: '/etc/postfix/meelu/sender-logins.cf', owner: 'root', group: 'postfix', mode: 0o640 },
  'postfix/lists.cf': { path: '/etc/postfix/meelu/lists.cf', owner: 'root', group: 'postfix', mode: 0o640 },
  'postfix/relay-password': { path: '/etc/postfix/meelu/relay-password', owner: 'root', group: 'root', mode: 0o600 },
  'dovecot/99-meelu.conf': { path: '/etc/dovecot/conf.d/99-meelu.conf', owner: 'root', group: 'dovecot', mode: 0o640 },
  'dovecot/meelu-sql.conf.ext': { path: '/etc/dovecot/meelu-sql.conf.ext', owner: 'root', group: 'dovecot', mode: 0o640 },
  'rspamd/dkim_signing.conf': { path: '/etc/rspamd/local.d/dkim_signing.conf', owner: 'root', group: '_rspamd', mode: 0o640 },
  'rspamd/arc.conf': { path: '/etc/rspamd/local.d/arc.conf', owner: 'root', group: '_rspamd', mode: 0o640 },
  'nginx/meelu.conf': { path: '/etc/nginx/conf.d/meelu.conf', owner: 'root', group: 'root', mode: 0o644 },
  'nftables/meelu.nft': { path: '/etc/nftables.d/meelu.nft', owner: 'root', group: 'root', mode: 0o600 },
};

export const DKIM_DIR = '/var/lib/rspamd/dkim';
export const DKIM_OWNER = { owner: '_rspamd', group: '_rspamd', mode: 0o600 };

/** Server certificate used by Postfix, Dovecot and the Meelu web interface. */
export const TLS_DIR = '/etc/meelu/tls';
export const TLS_OWNER = { owner: 'root', group: 'meelu-mail', mode: 0o640 };

/** Fixed command lines. A reload only happens after the matching check succeeds. */
/**
 * reload-or-restart also starts a stopped service (Postfix is not running right after its
 * package is installed without configuration). `nginx -t` writes its pid file in /run, which
 * the agent's sandbox keeps read-only: the test runs in a transient unit, outside the sandbox.
 */
export const SERVICES = {
  postfix: { check: ['postfix', 'check'], reload: ['systemctl', 'reload-or-restart', 'postfix'] },
  dovecot: { check: ['doveconf', '-n'], reload: ['systemctl', 'reload-or-restart', 'dovecot'] },
  rspamd: { check: ['rspamadm', 'configtest'], reload: ['systemctl', 'reload-or-restart', 'rspamd'] },
  nginx: {
    check: ['systemd-run', '--quiet', '--wait', '--collect', '--pipe', '--', 'nginx', '-t'],
    reload: ['systemctl', 'reload-or-restart', 'nginx'],
  },
  nftables: { check: ['nft', '-c', '-f', '/etc/nftables.d/meelu.nft'], reload: ['nft', '-f', '/etc/nftables.d/meelu.nft'] },
} as const;

/** fail2ban jails configured by the installer. */
export const JAILS = ['postfix-sasl', 'dovecot'] as const;

export const STATUS_UNITS = ['postfix', 'dovecot', 'rspamd', 'redis-server', 'mailman3', 'nftables', 'fail2ban'] as const;
