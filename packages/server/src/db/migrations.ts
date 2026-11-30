/**
 * Schema migrations, applied in order. Never edit a released migration: append a new one.
 *
 * Postfix and Dovecot read this database directly through a read-only SQLite
 * connection, using the `mail_*` views below, so the views are part of the contract
 * with the generated configuration (see src/configgen).
 */
export const migrations: string[] = [
  /* 1: initial schema */ `
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE admins (
    id            INTEGER PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    totp_secret   TEXT,             -- sealed with SecretBox
    totp_enabled  INTEGER NOT NULL DEFAULT 0,
    role          TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'readonly')),
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until  INTEGER,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE sessions (
    id_hash      TEXT PRIMARY KEY,  -- sha256 of the cookie value
    admin_id     INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
    csrf_token   TEXT NOT NULL,
    stage        TEXT NOT NULL CHECK (stage IN ('totp', 'full')),
    ip           TEXT,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL
  );

  CREATE TABLE domains (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE,
    active     INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE mailboxes (
    id            INTEGER PRIMARY KEY,
    domain_id     INTEGER NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
    local_part    TEXT NOT NULL,
    address       TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,     -- PHC argon2id string
    quota_mb      INTEGER NOT NULL DEFAULT 5120,
    send_only     INTEGER NOT NULL DEFAULT 0,
    active        INTEGER NOT NULL DEFAULT 1,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE aliases (
    id           INTEGER PRIMARY KEY,
    domain_id    INTEGER NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
    source       TEXT NOT NULL UNIQUE,  -- full address, or @domain for a catch-all
    destinations TEXT NOT NULL,         -- comma separated addresses
    active       INTEGER NOT NULL DEFAULT 1,
    created_at   INTEGER NOT NULL
  );

  CREATE TABLE dkim_keys (
    id          INTEGER PRIMARY KEY,
    domain_id   INTEGER NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
    selector    TEXT NOT NULL,
    algorithm   TEXT NOT NULL CHECK (algorithm IN ('ed25519', 'rsa')),
    private_key TEXT NOT NULL,          -- PEM sealed with SecretBox
    public_key  TEXT NOT NULL,          -- base64 value for the p= tag
    status      TEXT NOT NULL CHECK (status IN ('pending', 'active', 'retired')),
    created_at  INTEGER NOT NULL,
    UNIQUE (domain_id, selector)
  );

  CREATE TABLE api_keys (
    id           INTEGER PRIMARY KEY,
    name         TEXT NOT NULL,
    prefix       TEXT NOT NULL UNIQUE,
    key_hash     TEXT NOT NULL,
    scopes       TEXT NOT NULL,         -- JSON array
    allowed_ips  TEXT NOT NULL,         -- JSON array of CIDR, empty = any
    expires_at   INTEGER,
    last_used_at INTEGER,
    revoked_at   INTEGER,
    created_at   INTEGER NOT NULL
  );

  CREATE TABLE dns_providers (
    id         INTEGER PRIMARY KEY,
    kind       TEXT NOT NULL UNIQUE CHECK (kind IN ('cloudflare')),
    token      TEXT NOT NULL,           -- sealed with SecretBox
    created_at INTEGER NOT NULL
  );

  CREATE TABLE audit_log (
    id     INTEGER PRIMARY KEY,
    ts     INTEGER NOT NULL,
    actor  TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    ip     TEXT
  );
  CREATE INDEX audit_log_ts ON audit_log(ts);

  -- Append-only: the audit log cannot be modified or deleted through SQL.
  CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

  -- Views read by Postfix (sqlite: maps) and Dovecot (sql passdb/userdb).
  CREATE VIEW mail_domains AS
    SELECT name FROM domains WHERE active = 1;

  CREATE VIEW mail_mailboxes AS
    SELECT m.address, m.local_part, d.name AS domain, m.password_hash, m.quota_mb, m.send_only
    FROM mailboxes m JOIN domains d ON d.id = m.domain_id
    WHERE m.active = 1 AND d.active = 1;

  CREATE VIEW mail_aliases AS
    SELECT a.source, a.destinations
    FROM aliases a JOIN domains d ON d.id = a.domain_id
    WHERE a.active = 1 AND d.active = 1;

  -- Which authenticated login may use which envelope sender (smtpd_sender_login_maps).
  CREATE VIEW mail_sender_logins AS
    SELECT address AS sender, address AS login FROM mail_mailboxes
    UNION ALL
    SELECT a.source AS sender, a.destinations AS login FROM mail_aliases a
    WHERE a.source NOT LIKE '@%' AND instr(a.destinations, ',') = 0
      AND a.destinations IN (SELECT address FROM mail_mailboxes);
  `,
  /* 2: certificats (Let's Encrypt) */ `
  CREATE TABLE certificates (
    id          INTEGER PRIMARY KEY,
    names       TEXT NOT NULL,          -- JSON array, host name first
    issuer      TEXT NOT NULL,
    source      TEXT NOT NULL CHECK (source IN ('acme', 'acme-staging')),
    methods     TEXT NOT NULL,          -- JSON object name -> http-01 | dns-01
    not_before  INTEGER NOT NULL,
    not_after   INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    fullchain   TEXT NOT NULL,
    private_key TEXT NOT NULL,          -- PEM sealed with SecretBox
    created_at  INTEGER NOT NULL
  );

  -- HTTP-01 answers, read by the port 80 listener (also from another process, e.g. the CLI).
  CREATE TABLE acme_challenges (
    token             TEXT PRIMARY KEY,
    key_authorization TEXT NOT NULL,
    expires_at        INTEGER NOT NULL
  );
  `,
  /* 3: listes de diffusion (Mailman 3 Core) */ `
  CREATE TABLE lists (
    id          INTEGER PRIMARY KEY,
    domain_id   INTEGER NOT NULL REFERENCES domains(id),
    local_part  TEXT NOT NULL,
    address     TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('discussion', 'announce')),
    created_at  INTEGER NOT NULL
  );

  -- Every address Mailman answers for a list, routed by Postfix to Mailman's LMTP server
  -- (transport_maps) and accepted as a valid recipient (virtual_mailbox_maps).
  CREATE VIEW mail_list_addresses AS
    WITH suffix(s) AS (VALUES (''), ('-bounces'), ('-confirm'), ('-join'), ('-leave'), ('-owner'), ('-request'), ('-subscribe'), ('-unsubscribe'))
    SELECT l.local_part || suffix.s || '@' || d.name AS address, l.address AS list
    FROM lists l JOIN domains d ON d.id = l.domain_id, suffix
    WHERE d.active = 1;
  `,
];
