import { HEADER, safe } from './util.js';
import type { GenInput } from './index.js';
import { TLS_DIR } from './postfix.js';

/**
 * Dovecot 2.3 syntax (Debian 12, Ubuntu 24.04). Dovecot 2.4 (Debian 13) changed the
 * configuration format and needs its own generator: tracked as a follow-up.
 */
export function dovecotConf(i: GenInput): string {
  const host = safe(i.hostname, 'hostname');
  return `${HEADER}
protocols = imap lmtp
listen = *, ::

# --- TLS : IMAP uniquement chiffré (993), pas de 143 en clair ---
ssl = required
ssl_cert = <${TLS_DIR}/${host}/fullchain.pem
ssl_key = <${TLS_DIR}/${host}/privkey.pem
ssl_min_protocol = TLSv1.2
ssl_prefer_server_ciphers = yes
disable_plaintext_auth = yes

service imap-login {
  inet_listener imap {
    port = 0
  }
  inet_listener imaps {
    port = 993
    ssl = yes
  }
}

# --- Stockage ---
mail_location = maildir:/var/vmail/%d/%n/Maildir
mail_uid = vmail
mail_gid = vmail
first_valid_uid = 100

# --- Authentification depuis la base Meelu ---
auth_mechanisms = plain login
auth_failure_delay = 2 secs
!include_try /etc/dovecot/conf.d/auth-system.conf.ext
passdb {
  driver = sql
  args = /etc/dovecot/meelu-sql.conf.ext
}
userdb {
  driver = sql
  args = /etc/dovecot/meelu-sql.conf.ext
}

# --- SASL pour Postfix et livraison LMTP ---
service auth {
  unix_listener /var/spool/postfix/private/auth {
    mode = 0660
    user = postfix
    group = postfix
  }
}
service lmtp {
  unix_listener /var/spool/postfix/private/dovecot-lmtp {
    mode = 0600
    user = postfix
    group = postfix
  }
}

# --- Quotas et Sieve ---
mail_plugins = $mail_plugins quota
protocol lmtp {
  mail_plugins = $mail_plugins sieve
  postmaster_address = postmaster@${host}
}
plugin {
  quota = maildir:User quota
  quota_exceeded_message = Boîte pleine.
}
`;
}

/** Read-only queries on the mail_* views. Send-only mailboxes may authenticate for SMTP but not IMAP. */
export function dovecotSql(dbPath: string): string {
  const db = safe(dbPath, 'dbPath');
  return `${HEADER}
driver = sqlite
connect = ${db}
default_pass_scheme = ARGON2ID

password_query = SELECT address AS user, '{ARGON2ID}' || password_hash AS password \\
  FROM mail_mailboxes WHERE address = '%u' AND (send_only = 0 OR '%s' = 'smtp')

user_query = SELECT '/var/vmail/' || domain || '/' || local_part AS home, \\
  '*:storage=' || quota_mb || 'M' AS quota_rule \\
  FROM mail_mailboxes WHERE address = '%u' AND send_only = 0

iterate_query = SELECT address AS user FROM mail_mailboxes WHERE send_only = 0
`;
}
