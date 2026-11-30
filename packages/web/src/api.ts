/** Thin fetch wrapper: JSON in and out, CSRF header on writes, French error messages from the API. */
let csrf: string | undefined;
export const setCsrf = (t: string | undefined) => {
  csrf = t;
};

export const getCsrf = () => csrf;

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public issues?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && csrf) headers['X-CSRF-Token'] = csrf;
  const res = await fetch(`/api/v1${path}`, {
    method,
    headers,
    credentials: 'same-origin',
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const issues = (data as { issues?: { path: string; message: string }[] }).issues;
    const msg = issues?.length ? issues.map((i) => i.message).join(' · ') : (data as { message?: string }).message;
    throw new ApiError(res.status, msg ?? `Erreur ${res.status}`, issues);
  }
  return data as T;
}

export interface Me {
  username: string;
  role: 'admin' | 'readonly';
  csrf: string;
  totpEnabled: boolean;
}
export interface Domain {
  id: number;
  name: string;
  active: boolean;
  mailboxes: number;
  aliases: number;
  createdAt: number;
}
export interface DkimKey {
  id: number;
  selector: string;
  algorithm: 'ed25519' | 'rsa';
  status: 'pending' | 'active' | 'retired';
  createdAt: number;
}
export interface Mailbox {
  id: number;
  address: string;
  name: string;
  quotaMb: number;
  sendOnly: boolean;
  active: boolean;
}
export interface Alias {
  id: number;
  source: string;
  destinations: string[];
  active: boolean;
  catchAll: boolean;
}
export interface RecordCheck {
  type: string;
  name: string;
  value: string;
  purpose: string;
  status?: 'ok' | 'different' | 'missing' | 'conflict';
  found?: string[];
}
export interface ApiKey {
  id: number;
  name: string;
  prefix: string;
  scopes: string[];
  allowedIps: string[];
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
}
export interface Settings {
  hostname: string;
  heloName: string | null;
  mode: 'prod' | 'local';
  adminIps: string[];
  lanNetworks: string[];
  sshPort: number;
  dmarcPolicy: string;
  relayHost: string | null;
  relayUser: string | null;
  relayPasswordSet: boolean;
  proxy: 'none' | 'nginx';
  uiHostname: string;
}

export const fmtDate = (t: number | null) => (t ? new Date(t * 1000).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
