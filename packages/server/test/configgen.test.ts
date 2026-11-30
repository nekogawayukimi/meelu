import { describe, it, expect } from 'vitest';
import { generateAll, safe } from '../src/configgen/index.js';

const base = { hostname: 'mail.example.org', dbPath: '/var/lib/meelu/meelu.db', lanNetworks: ['192.168.1.0/24', 'fd00::/8'], sshPort: 22, dkim: [{ domain: 'example.org', selector: 'm2026a' }, { domain: 'example.org', selector: 'm2026ra' }] };

describe('génération de configuration', () => {
  it('produit les fichiers attendus', () => {
    const f = generateAll({ ...base, mode: 'prod' });
    expect(Object.keys(f).sort()).toMatchSnapshot();
    expect(f['postfix/main.cf']).toContain('myhostname = mail.example.org');
    expect(f['postfix/main.cf']).toContain('smtpd_tls_auth_only = yes');
    expect(f['postfix/master.cf']).toContain('reject_sender_login_mismatch');
    expect(f['dovecot/meelu-sql.conf.ext']).toContain("'{ARGON2ID}' || password_hash");
    expect(f['rspamd/dkim_signing.conf']).toContain('selector = "m2026ra"');
    expect(f['nftables/meelu.nft']).toContain('tcp dport { 25, 80, 443, 465, 587, 993 } accept');
    // Interface moved to 8443 because 443 belongs to another web server.
    expect(generateAll({ ...base, mode: 'prod', webPort: 8443 })['nftables/meelu.nft']).toContain('tcp dport { 25, 80, 443, 465, 587, 993, 8443 } accept');
  });

  it('limite les ports mail au réseau local en mode local', () => {
    const nft = generateAll({ ...base, mode: 'local' })['nftables/meelu.nft'];
    expect(nft).toContain('ip saddr { 192.168.1.0/24 } tcp dport { 25, 465, 587, 993 } accept');
    expect(nft).toContain('ip6 saddr { fd00::/8 }');
    expect(nft).not.toContain('80, 443');
  });

  it('refuse les valeurs qui pourraient injecter de la configuration', () => {
    expect(() => safe('mail.example.org\nrelayhost = evil', 'hostname')).toThrow();
    expect(() => generateAll({ ...base, mode: 'prod', hostname: 'a b' })).toThrow();
  });
});

describe('accord avec meelu-agent', () => {
  it('chaque fichier généré a une destination connue de l’agent', async () => {
    const { TARGETS } = await import('../../agent/src/targets.js');
    const names = Object.keys(generateAll({ ...base, mode: 'prod' }));
    expect(names.filter((n) => !(n in TARGETS))).toEqual([]);
  });
});

describe('Dovecot 2.4 et relais authentifié', () => {
  it('génère la syntaxe Dovecot 2.4 (Debian 13)', () => {
    const f = generateAll({ ...base, mode: 'prod', dovecotVersion: '2.4' });
    const conf = f['dovecot/99-meelu.conf']!;
    expect(conf).toContain('ssl_server_cert_file = /etc/meelu/tls/mail.example.org/fullchain.pem');
    expect(conf).toContain('auth_allow_cleartext = no');
    expect(conf).toContain('sqlite_readonly = yes');
    expect(conf).not.toMatch(/mail_location|disable_plaintext_auth|ssl_cert = </);
    expect(f['dovecot/meelu-sql.conf.ext']).toContain("'%{protocol}' = 'smtp'");
    expect(f['dovecot/meelu-sql.conf.ext']).toContain('quota_storage_size');
    // 2.3 is unchanged by default.
    expect(generateAll({ ...base, mode: 'prod' })['dovecot/99-meelu.conf']).toContain('mail_location = maildir:');
  });

  it('relais avec identifiants : SASL, TLS obligatoire, mot de passe hors de main.cf', () => {
    const f = generateAll({ ...base, mode: 'local', relayHost: '[smtp.relais.fr]:465', relayAuth: { user: 'meelu@relais.fr', password: 'p@ss word' } });
    expect(f['postfix/main.cf']).toContain('smtp_sasl_password_maps = texthash:/etc/postfix/meelu/relay-password');
    expect(f['postfix/main.cf']).toContain('smtp_tls_security_level = encrypt');
    expect(f['postfix/main.cf']).toContain('smtp_tls_wrappermode = yes');
    expect(f['postfix/main.cf']).not.toContain('p@ss word');
    expect(f['postfix/relay-password']).toContain('[smtp.relais.fr]:465 meelu@relais.fr:p@ss word');
    expect(generateAll({ ...base, mode: 'local' })['postfix/relay-password']).not.toMatch(/:/);
  });
});
