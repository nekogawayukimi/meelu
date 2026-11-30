import { Resolver } from 'node:dns/promises';
import type { ExpectedRecord, RecordCheck } from './records.js';
import { compare } from './records.js';

export type Lookup = (type: ExpectedRecord['type'], name: string) => Promise<string[]>;

/** Queries public resolvers (not the local one) so the check reflects what other servers see. */
export function publicLookup(servers = ['1.1.1.1', '9.9.9.9']): Lookup {
  const r = new Resolver({ timeout: 4000, tries: 2 });
  r.setServers(servers);
  return async (type, name) => {
    try {
      switch (type) {
        case 'MX':
          return (await r.resolveMx(name)).map((m) => `${m.priority} ${m.exchange}`);
        case 'TXT':
          return (await r.resolveTxt(name)).map((parts) => parts.join(''));
        case 'CNAME':
          return await r.resolveCname(name);
        case 'A':
          return await r.resolve4(name);
        case 'AAAA':
          return await r.resolve6(name);
      }
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'ENODATA' || code === 'ENOTFOUND') return [];
      throw e;
    }
  };
}

export async function checkRecords(expected: ExpectedRecord[], lookup: Lookup): Promise<RecordCheck[]> {
  return Promise.all(expected.map(async (e) => compare(e, await lookup(e.type, e.name))));
}
