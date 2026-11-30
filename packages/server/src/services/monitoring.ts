import { Resolver } from 'node:dns/promises';
import type { Ctx } from '../app.js';

/** DNS blocklists checked for the server's addresses. Spamhaus refuses public resolvers: the system resolver is used. */
export const DNSBLS = ['zen.spamhaus.org', 'b.barracudacentral.org', 'bl.spamcop.net', 'psbl.surriel.com'];

export type DnsblLookup = (name: string) => Promise<string[]>;

export const systemDnsbl: DnsblLookup = async (name) => {
  const r = new Resolver({ timeout: 4000, tries: 1 });
  try {
    return await r.resolve4(name);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOTFOUND' || code === 'ENODATA') return [];
    throw e;
  }
};

function reverse(ip: string): string | null {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip.split('.').reverse().join('.');
  return null; // IPv6 blocklist queries are not supported by most lists.
}

export interface BlacklistResult {
  ip: string;
  list: string;
  status: 'clean' | 'listed' | 'unknown';
  detail?: string;
}

export async function checkBlacklists(ctx: Ctx, lookup: DnsblLookup = ctx.dnsbl ?? systemDnsbl): Promise<BlacklistResult[]> {
  const ips = await ctx.lookup('A', ctx.cfg.hostname).catch(() => [] as string[]);
  const out: BlacklistResult[] = [];
  for (const ip of ips) {
    const rev = reverse(ip);
    if (!rev) continue;
    for (const list of DNSBLS) {
      try {
        const answers = await lookup(`${rev}.${list}`);
        // 127.255.255.x : the list refused the query (public or rate-limited resolver).
        if (answers.some((a) => a.startsWith('127.255.255.'))) out.push({ ip, list, status: 'unknown', detail: 'requête refusée par la liste (résolveur public ?)' });
        else if (answers.length) out.push({ ip, list, status: 'listed', detail: answers.join(', ') });
        else out.push({ ip, list, status: 'clean' });
      } catch (e) {
        out.push({ ip, list, status: 'unknown', detail: (e as Error).message });
      }
    }
  }
  return out;
}

export interface SpamStats {
  scanned: number;
  actions: Record<string, number>;
  learned: number;
}

/** Counters from Rspamd's controller (local only, no password needed from 127.0.0.1). */
export async function spamStats(ctx: Ctx): Promise<SpamStats> {
  const res = await (ctx.fetchImpl ?? fetch)('http://127.0.0.1:11334/stat', { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Rspamd : HTTP ${res.status}`);
  const j = (await res.json()) as { scanned?: number; actions?: Record<string, number>; learned?: number };
  return { scanned: j.scanned ?? 0, actions: j.actions ?? {}, learned: j.learned ?? 0 };
}
