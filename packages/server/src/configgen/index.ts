import type { Mode } from '../config.js';
import { postfixMain, postfixMaster, postfixMaps, relayPassword } from './postfix.js';
import { dovecotConf, dovecotSql } from './dovecot.js';
import { rspamdDkim } from './rspamd.js';
import { nftables } from './nftables.js';
import { nginxVhost } from './nginx.js';

export interface DkimFile {
  domain: string;
  selector: string;
}

export interface GenInput {
  hostname: string;
  /**
   * Name announced in HELO/EHLO when sending, when it differs from the host name: the name of the
   * server's reverse DNS (PTR), which receiving servers compare with the HELO name.
   */
  heloName?: string | undefined;
  mode: Mode;
  dbPath: string;
  /** Networks allowed to reach SMTP/IMAP in local mode. */
  lanNetworks: string[];
  sshPort: number;
  /** Port of the Meelu web interface, opened in production when it is not 443. */
  webPort?: number;
  /** Optional outbound relay, "[host]:port". */
  relayHost?: string | undefined;
  dkim: DkimFile[];
  /** Dovecot major version on this system (2.4 on Debian 13). */
  dovecotVersion?: '2.3' | '2.4';
  /** Credentials for the outbound relay, when it requires authentication. */
  relayAuth?: { user: string; password: string } | undefined;
  /** nginx vhost publishing the interface and the MTA-STS policies. */
  proxy?: ProxyInput | undefined;
}

export interface ProxyInput {
  /** Domain or sub-domain of the interface (e.g. admin.example.org). */
  uiHostname: string;
  /** mta-sts.<domain> for each active domain. */
  mtaStsHosts: string[];
  /** Meelu's local HTTP port, and its local port for Let's Encrypt HTTP-01 answers. */
  upstreamPort: number;
  acmePort?: number | undefined;
}

/**
 * Generated files, keyed by the logical name that meelu-agent maps to a fixed path.
 * The agent refuses any name that is not in its own table, so this list and
 * packages/agent/src/targets.ts must stay in sync (checked by a test).
 */
export function generateAll(i: GenInput): Record<string, string> {
  return {
    'postfix/main.cf': postfixMain(i),
    'postfix/master.cf': postfixMaster(),
    ...Object.fromEntries(Object.entries(postfixMaps(i.dbPath)).map(([k, v]) => [`postfix/${k}`, v])),
    'dovecot/99-meelu.conf': dovecotConf(i),
    'dovecot/meelu-sql.conf.ext': dovecotSql(i),
    'postfix/relay-password': relayPassword(i),
    'rspamd/dkim_signing.conf': rspamdDkim(i.dkim),
    'rspamd/arc.conf': rspamdDkim(i.dkim),
    'nftables/meelu.nft': nftables(i),
    ...(i.proxy ? { 'nginx/meelu.conf': nginxVhost(i) } : {}),
  };
}

export { HEADER, safe } from './util.js';
