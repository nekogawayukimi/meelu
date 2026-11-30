import { HEADER, safe } from './util.js';
import type { GenInput } from './index.js';

export const TLS_DIR = '/etc/meelu/tls';

export function postfixMain(i: GenInput): string {
  const host = safe(i.hostname, 'hostname');
  const relay = i.relayHost ? relayConf(i) : '';
  const helo =
    i.heloName && i.heloName !== i.hostname
      ? `# Nom annoncé en envoi : celui du DNS inverse de l'adresse IP, qui diffère du nom d'hôte.\nsmtp_helo_name = ${safe(i.heloName, 'nom HELO')}\n`
      : '';
  return `${HEADER}
# --- Identité ---
myhostname = ${host}
myorigin = $myhostname
mydestination = localhost
mynetworks = 127.0.0.0/8 [::1]/128
inet_interfaces = all
inet_protocols = all
smtpd_banner = $myhostname ESMTP
biff = no
append_dot_mydomain = no
compatibility_level = 3.6
${helo}${relay}
# --- TLS entrant ---
smtpd_tls_chain_files = ${TLS_DIR}/${host}/privkey.pem, ${TLS_DIR}/${host}/fullchain.pem
smtpd_tls_security_level = may
smtpd_tls_auth_only = yes
smtpd_tls_protocols = >=TLSv1.2
smtpd_tls_mandatory_protocols = >=TLSv1.2
smtpd_tls_mandatory_ciphers = high
smtpd_tls_loglevel = 1
smtpd_tls_received_header = yes

# --- TLS sortant (opportuniste, avec DANE si DNSSEC) ---
smtp_tls_security_level = ${i.relayHost && i.relayAuth ? 'encrypt' : 'dane'}
smtp_dns_support_level = dnssec
smtp_tls_protocols = >=TLSv1.2
smtp_tls_loglevel = 1

# --- Domaines et boîtes virtuels, lus dans la base Meelu (lecture seule) ---
# proxy: fait passer les requêtes par proxymap, hors chroot, seul processus à ouvrir la base.
virtual_mailbox_domains = proxy:sqlite:/etc/postfix/meelu/domains.cf
virtual_mailbox_maps = proxy:sqlite:/etc/postfix/meelu/mailboxes.cf, proxy:sqlite:/etc/postfix/meelu/lists.cf
virtual_alias_maps = proxy:sqlite:/etc/postfix/meelu/aliases.cf
virtual_transport = lmtp:unix:private/dovecot-lmtp
# Listes de diffusion : remises à Mailman 3 (LMTP local) ; « + » sert aux adresses de confirmation.
transport_maps = proxy:sqlite:/etc/postfix/meelu/lists.cf
recipient_delimiter = +
smtpd_sender_login_maps = proxy:sqlite:/etc/postfix/meelu/sender-logins.cf

# --- Authentification (activée uniquement sur 465/587, voir master.cf) ---
smtpd_sasl_type = dovecot
smtpd_sasl_path = private/auth
smtpd_sasl_auth_enable = no

# --- Restrictions ---
smtpd_helo_required = yes
disable_vrfy_command = yes
strict_rfc821_envelopes = yes
smtpd_relay_restrictions = permit_mynetworks, permit_sasl_authenticated, defer_unauth_destination
smtpd_recipient_restrictions = reject_non_fqdn_recipient, reject_unknown_recipient_domain, reject_unauth_pipelining
smtpd_sender_restrictions = reject_non_fqdn_sender, reject_unknown_sender_domain
smtpd_client_connection_rate_limit = 60
smtpd_client_auth_rate_limit = 20
message_size_limit = 52428800
mailbox_size_limit = 0

# --- Rspamd (antispam, DKIM, DMARC, ARC) ---
milter_protocol = 6
milter_default_action = accept
smtpd_milters = inet:127.0.0.1:11332
non_smtpd_milters = $smtpd_milters
`;
}

/** Outbound relay (smarthost). With credentials, TLS is mandatory and SASL is used. */
function relayConf(i: GenInput): string {
  const relay = safe(i.relayHost!, 'relayhost');
  if (!i.relayAuth) return `relayhost = ${relay}\n`;
  const port = Number(relay.split(':').pop());
  return `relayhost = ${relay}
smtp_sasl_auth_enable = yes
smtp_sasl_password_maps = texthash:/etc/postfix/meelu/relay-password
smtp_sasl_security_options = noanonymous
smtp_sasl_tls_security_options = noanonymous
${port === 465 ? 'smtp_tls_wrappermode = yes\n' : ''}`;
}

/** texthash: file read by Postfix at start-up; root only (mode 0600 set by meelu-agent). */
export function relayPassword(i: GenInput): string {
  if (!i.relayHost || !i.relayAuth) return `${HEADER}# Aucun relais authentifié.\n`;
  const { user, password } = i.relayAuth;
  if (/[\s]/.test(user) || /[\r\n]/.test(password)) throw new Error('Identifiants de relais invalides');
  return `${HEADER}${safe(i.relayHost, 'relayhost')} ${user}:${password}\n`;
}

/** Debian's default master.cf with submission (587) and submissions (465) enabled and locked down. */
export function postfixMaster(): string {
  const sub = (name: string, extra: string[]) =>
    [
      `${name.padEnd(11)} inet  n       -       y       -       -       smtpd`,
      `  -o syslog_name=postfix/${name}`,
      ...extra,
      '  -o smtpd_sasl_auth_enable=yes',
      '  -o smtpd_tls_auth_only=yes',
      '  -o smtpd_client_restrictions=permit_sasl_authenticated,reject',
      '  -o smtpd_sender_restrictions=reject_sender_login_mismatch,reject_non_fqdn_sender',
      '  -o smtpd_relay_restrictions=permit_sasl_authenticated,reject',
      '  -o smtpd_recipient_restrictions=reject_non_fqdn_recipient,permit_sasl_authenticated,reject',
      '  -o milter_macro_daemon_name=ORIGINATING',
    ].join('\n');
  return `${HEADER}
# service type  private unpriv  chroot  wakeup  maxproc command + args
smtp      inet  n       -       y       -       -       smtpd
${sub('submission', ['  -o smtpd_tls_security_level=encrypt'])}
${sub('submissions', ['  -o smtpd_tls_wrappermode=yes', '  -o smtpd_tls_security_level=encrypt'])}
pickup    unix  n       -       y       60      1       pickup
cleanup   unix  n       -       y       -       0       cleanup
qmgr      unix  n       -       n       300     1       qmgr
tlsmgr    unix  -       -       y       1000?   1       tlsmgr
rewrite   unix  -       -       y       -       -       trivial-rewrite
bounce    unix  -       -       y       -       0       bounce
defer     unix  -       -       y       -       0       bounce
trace     unix  -       -       y       -       0       bounce
verify    unix  -       -       y       -       1       verify
flush     unix  n       -       y       1000?   0       flush
proxymap  unix  -       -       n       -       -       proxymap
proxywrite unix -       -       n       -       1       proxymap
smtp      unix  -       -       y       -       -       smtp
relay     unix  -       -       y       -       -       smtp
  -o syslog_name=postfix/$service_name
showq     unix  n       -       y       -       -       showq
error     unix  -       -       y       -       -       error
retry     unix  -       -       y       -       -       error
discard   unix  -       -       y       -       -       discard
local     unix  -       n       n       -       -       local
virtual   unix  -       n       n       -       -       virtual
lmtp      unix  -       -       y       -       -       lmtp
anvil     unix  -       -       y       -       1       anvil
scache    unix  -       -       y       -       1       scache
postlog   unix-dgram n  -       n       -       1       postlogd
`;
}

/**
 * Postfix sqlite: lookup tables. Postfix runs these queries on the views defined in
 * src/db/migrations.ts; %s is escaped by Postfix itself.
 */
export function postfixMaps(dbPath: string): Record<string, string> {
  const db = safe(dbPath, 'dbPath');
  const map = (query: string) => `${HEADER}dbpath = ${db}\nquery = ${query}\n`;
  return {
    'domains.cf': map("SELECT 1 FROM mail_domains WHERE name = '%s'"),
    'mailboxes.cf': map("SELECT 1 FROM mail_mailboxes WHERE address = '%s' AND send_only = 0"),
    'aliases.cf': map("SELECT destinations FROM mail_aliases WHERE source = '%s'"),
    'sender-logins.cf': map("SELECT login FROM mail_sender_logins WHERE sender = '%s'"),
    'lists.cf': map("SELECT 'lmtp:[127.0.0.1]:8024' FROM mail_list_addresses WHERE address = '%s'"),
  };
}
