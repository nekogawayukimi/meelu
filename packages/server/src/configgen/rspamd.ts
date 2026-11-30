import { HEADER, safe } from './util.js';
import type { DkimFile } from './index.js';

export const DKIM_DIR = '/var/lib/rspamd/dkim';

/**
 * DKIM (and ARC) signing with every active selector of a domain, so each message carries
 * both an ed25519 and an RSA signature. Only authenticated or local mail is signed, and the
 * signing domain must be exactly the From domain.
 */
export function rspamdDkim(keys: DkimFile[]): string {
  const byDomain = new Map<string, string[]>();
  for (const k of keys) byDomain.set(k.domain, [...(byDomain.get(k.domain) ?? []), k.selector]);
  const domains = [...byDomain]
    .map(([d, sels]) => {
      const dom = safe(d, 'domaine');
      const list = sels
        .map((s) => `      { path = "${DKIM_DIR}/${dom}.${safe(s, 'sélecteur')}.key"; selector = "${s}"; }`)
        .join('\n');
      return `  ${dom} {\n    selectors = [\n${list}\n    ];\n  }`;
    })
    .join('\n');
  return `${HEADER}
enabled = true;
sign_authenticated = true;
sign_local = true;
sign_inbound = false;
use_domain = "header";
use_esld = false;
allow_username_mismatch = false;
allow_hdrfrom_mismatch = false;
try_fallback = false;

domain {
${domains}
}
`;
}
