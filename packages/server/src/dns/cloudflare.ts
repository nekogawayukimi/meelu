import type { ExpectedRecord } from './records.js';
import { compare } from './records.js';

/**
 * Minimal Cloudflare API v4 client: only what Meelu needs (token check, zones, DNS records).
 * Kept dependency-free and with an injectable fetch so it can be tested offline.
 */
export interface CfRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  priority?: number;
  ttl: number;
  proxied?: boolean;
  comment?: string | null;
}

export interface CfZone {
  id: string;
  name: string;
  status: string;
}

export class CloudflareError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

type Fetch = typeof fetch;
const API = 'https://api.cloudflare.com/client/v4';
export const MANAGED_COMMENT = 'meelu';
export const ACME_COMMENT = 'meelu-acme';

export class Cloudflare {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const json = (await res.json().catch(() => ({}))) as { success?: boolean; result?: T; errors?: { message: string }[] };
    if (!res.ok || !json.success) {
      const msg = json.errors?.map((e) => e.message).join('; ') || `HTTP ${res.status}`;
      throw new CloudflareError(`Cloudflare : ${msg}`, res.status);
    }
    return json.result as T;
  }

  /** Token must be active. Global API keys are refused by construction (they use other headers). */
  async verifyToken(): Promise<{ status: string }> {
    return this.call('GET', '/user/tokens/verify');
  }

  async listZones(): Promise<CfZone[]> {
    const zones: CfZone[] = [];
    for (let page = 1; page < 50; page++) {
      const batch = await this.call<CfZone[]>('GET', `/zones?per_page=50&page=${page}`);
      zones.push(...batch.map(({ id, name, status }) => ({ id, name, status })));
      if (batch.length < 50) break;
    }
    return zones;
  }

  /** Finds the zone holding `domain` (longest matching zone name). */
  async zoneFor(domain: string): Promise<CfZone | undefined> {
    const zones = await this.listZones();
    return zones
      .filter((z) => domain === z.name || domain.endsWith(`.${z.name}`))
      .sort((a, b) => b.name.length - a.name.length)[0];
  }

  async listRecords(zoneId: string): Promise<CfRecord[]> {
    const out: CfRecord[] = [];
    for (let page = 1; page < 100; page++) {
      const batch = await this.call<CfRecord[]>('GET', `/zones/${zoneId}/dns_records?per_page=100&page=${page}`);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  createRecord(zoneId: string, r: RecordBody): Promise<CfRecord> {
    return this.call('POST', `/zones/${zoneId}/dns_records`, r);
  }

  updateRecord(zoneId: string, id: string, r: RecordBody): Promise<CfRecord> {
    return this.call('PUT', `/zones/${zoneId}/dns_records/${id}`, r);
  }

  /**
   * Only ever used for the temporary _acme-challenge TXT records Meelu itself created
   * a moment before (by id). Mail records are never deleted.
   */
  async deleteAcmeChallenge(zoneId: string, record: CfRecord): Promise<void> {
    if (record.type !== 'TXT' || !record.name.startsWith('_acme-challenge.') || record.comment !== ACME_COMMENT) {
      throw new CloudflareError('Suppression refusée : ce n’est pas un enregistrement de validation créé par Meelu', 0);
    }
    await this.call('DELETE', `/zones/${zoneId}/dns_records/${record.id}`);
  }
}

export interface RecordBody {
  type: string;
  name: string;
  content: string;
  ttl: number;
  priority?: number;
  proxied?: boolean;
  comment?: string;
}

export interface PlannedChange {
  action: 'create' | 'update';
  recordId?: string;
  before?: string;
  body: RecordBody;
  purpose: ExpectedRecord['purpose'];
}

function toBody(e: ExpectedRecord): RecordBody {
  const base = { type: e.type, name: e.name, ttl: 3600, comment: MANAGED_COMMENT };
  if (e.type === 'MX') {
    const [prio, host] = e.value.split(' ');
    return { ...base, content: host!, priority: Number(prio) };
  }
  if (e.type === 'CNAME') return { ...base, content: e.value, proxied: false };
  return { ...base, content: e.value };
}

const cfValue = (r: CfRecord): string => (r.type === 'MX' ? `${r.priority ?? 0} ${r.content}` : r.content);

/**
 * Computes the changes that bring a zone in line with the expected mail records.
 *
 * Safety rules:
 *  - only records with the same name and type as an expected mail record are ever touched;
 *  - records are never deleted;
 *  - for policy records (SPF, DMARC, MTA-STS, TLS-RPT) only the record carrying the same
 *    version tag is updated, so an unrelated TXT on the apex (site verification…) is left alone;
 *  - when several conflicting policy records exist, nothing is changed and the conflict is reported.
 */
export function planChanges(expected: ExpectedRecord[], existing: CfRecord[]): { changes: PlannedChange[]; conflicts: ExpectedRecord[] } {
  const changes: PlannedChange[] = [];
  const conflicts: ExpectedRecord[] = [];
  for (const e of expected) {
    const same = existing.filter((r) => r.type === e.type && r.name.toLowerCase() === e.name.toLowerCase());
    const check = compare(e, same.map(cfValue));
    if (check.status === 'ok') continue;
    if (check.status === 'conflict') {
      conflicts.push(e);
      continue;
    }
    let target: CfRecord | undefined;
    if (e.match === 'prefix') target = same.find((r) => r.content.replace(/^"|"$/g, '').toLowerCase().startsWith(e.prefix!.toLowerCase()));
    else if (e.type === 'CNAME' || e.type === 'MX') target = same.length === 1 ? same[0] : undefined;
    if (e.type === 'MX' && same.length > 1) {
      // Several MX already: add ours rather than replacing someone else's.
      changes.push({ action: 'create', body: toBody(e), purpose: e.purpose });
      continue;
    }
    changes.push(
      target
        ? { action: 'update', recordId: target.id, before: cfValue(target), body: toBody(e), purpose: e.purpose }
        : { action: 'create', body: toBody(e), purpose: e.purpose },
    );
  }
  return { changes, conflicts };
}

export async function applyChanges(cf: Cloudflare, zoneId: string, changes: PlannedChange[]): Promise<number> {
  let n = 0;
  for (const c of changes) {
    if (c.action === 'create') await cf.createRecord(zoneId, c.body);
    else await cf.updateRecord(zoneId, c.recordId!, c.body);
    n++;
  }
  return n;
}
