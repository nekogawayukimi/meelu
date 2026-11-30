import type { DkimKey } from '../services/dkim.js';

export type RecordType = 'MX' | 'TXT' | 'CNAME' | 'A' | 'AAAA';

export interface ExpectedRecord {
  type: RecordType;
  /** Fully qualified name, without trailing dot. */
  name: string;
  /** For MX this is "<priority> <host>"; TXT values are unquoted. */
  value: string;
  /** What the record is for, used to group and to know what Meelu may manage. */
  purpose: 'mx' | 'spf' | 'dkim' | 'dmarc' | 'mta-sts' | 'tls-rpt' | 'autoconfig';
  /** How to compare with what is published: exact value, or "same tag prefix" for policy records. */
  match: 'exact' | 'prefix';
  prefix?: string;
}

export interface DnsPolicy {
  hostname: string;
  dmarcPolicy: 'none' | 'quarantine' | 'reject';
  reportAddress?: string | undefined;
  /** Changes whenever the MTA-STS policy file changes. */
  mtaStsId: string;
}

/** TXT values longer than 255 bytes are split into several strings by the DNS layer; we keep one logical value. */
export function expectedRecords(domain: string, dkim: DkimKey[], policy: DnsPolicy): ExpectedRecord[] {
  const rua = policy.reportAddress ?? `dmarc@${domain}`;
  const out: ExpectedRecord[] = [
    { type: 'MX', name: domain, value: `10 ${policy.hostname}`, purpose: 'mx', match: 'exact' },
    { type: 'TXT', name: domain, value: 'v=spf1 mx -all', purpose: 'spf', match: 'prefix', prefix: 'v=spf1' },
  ];
  for (const k of dkim.filter((k) => k.status !== 'retired')) {
    out.push({
      type: 'TXT',
      name: `${k.selector}._domainkey.${domain}`,
      value: `v=DKIM1; k=${k.algorithm}; p=${k.publicKey}`,
      purpose: 'dkim',
      match: 'exact',
    });
  }
  out.push(
    {
      type: 'TXT',
      name: `_dmarc.${domain}`,
      value: `v=DMARC1; p=${policy.dmarcPolicy}; adkim=s; aspf=s; rua=mailto:${rua}`,
      purpose: 'dmarc',
      match: 'prefix',
      prefix: 'v=DMARC1',
    },
    { type: 'TXT', name: `_mta-sts.${domain}`, value: `v=STSv1; id=${policy.mtaStsId}`, purpose: 'mta-sts', match: 'prefix', prefix: 'v=STSv1' },
    { type: 'CNAME', name: `mta-sts.${domain}`, value: policy.hostname, purpose: 'mta-sts', match: 'exact' },
    {
      type: 'TXT',
      name: `_smtp._tls.${domain}`,
      value: `v=TLSRPTv1; rua=mailto:tls-reports@${domain}`,
      purpose: 'tls-rpt',
      match: 'prefix',
      prefix: 'v=TLSRPTv1',
    },
    { type: 'CNAME', name: `autoconfig.${domain}`, value: policy.hostname, purpose: 'autoconfig', match: 'exact' },
  );
  return out;
}

/** Normalises a DNS value for comparison: drops quotes, joins split TXT strings, lowercases hosts. */
export function normalise(type: RecordType, value: string): string {
  let v = value.trim();
  if (type === 'TXT') v = v.replace(/"\s*"/g, '').replace(/^"|"$/g, '').replace(/\s*;\s*/g, '; ').replace(/;\s*$/, '');
  if (type === 'MX' || type === 'CNAME') v = v.toLowerCase().replace(/\.$/, '').replace(/\s+/g, ' ');
  return v;
}

export type RecordStatus = 'ok' | 'different' | 'missing' | 'conflict';

export interface RecordCheck extends ExpectedRecord {
  status: RecordStatus;
  found: string[];
}

/**
 * Compares an expected record with the values found for the same name and type.
 * `conflict` means several policy records exist (e.g. two SPF records), which receivers treat as an error.
 */
export function compare(expected: ExpectedRecord, found: string[]): RecordCheck {
  const want = normalise(expected.type, expected.value);
  const got = found.map((f) => normalise(expected.type, f));
  if (expected.match === 'exact') {
    return { ...expected, found, status: got.includes(want) ? 'ok' : got.length ? 'different' : 'missing' };
  }
  const same = got.filter((g) => g.toLowerCase().startsWith(expected.prefix!.toLowerCase()));
  if (same.length > 1) return { ...expected, found, status: 'conflict' };
  if (same.length === 0) return { ...expected, found, status: 'missing' };
  return { ...expected, found, status: same[0] === want ? 'ok' : 'different' };
}
