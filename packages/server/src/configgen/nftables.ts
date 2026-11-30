import { HEADER, safe } from './util.js';
import type { GenInput } from './index.js';

/**
 * A dedicated nftables table with a default-drop input policy. 443 stays public in
 * production because it also serves MTA-STS policies; the admin UI is restricted by
 * IP inside Meelu itself.
 */
export function nftables(i: GenInput): string {
  const ssh = Number.isInteger(i.sshPort) && i.sshPort > 0 && i.sshPort < 65536 ? i.sshPort : 22;
  const lan = i.lanNetworks.map((n) => safe(n, 'réseau'));
  const v4 = lan.filter((n) => !n.includes(':'));
  const v6 = lan.filter((n) => n.includes(':'));
  const pub = [25, 80, 443, 465, 587, 993];
  if (i.webPort && Number.isInteger(i.webPort) && i.webPort > 0 && i.webPort < 65536 && !pub.includes(i.webPort)) pub.push(i.webPort);
  const mail =
    i.mode === 'prod'
      ? `    tcp dport { ${pub.join(', ')} } accept`
      : [
          v4.length ? `    ip saddr { ${v4.join(', ')} } tcp dport { 25, 465, 587, 993 } accept` : '',
          v6.length ? `    ip6 saddr { ${v6.join(', ')} } tcp dport { 25, 465, 587, 993 } accept` : '',
        ]
          .filter(Boolean)
          .join('\n');
  return `${HEADER}
table inet meelu
delete table inet meelu
table inet meelu {
  chain input {
    type filter hook input priority 0; policy drop;
    ct state established,related accept
    ct state invalid drop
    iif lo accept
    meta l4proto { icmp, ipv6-icmp } accept
    tcp dport ${ssh} accept
${mail}
  }
}
`;
}
