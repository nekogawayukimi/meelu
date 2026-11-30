/**
 * Minimal client for the Mailman 3 Core REST API (v3.1), reachable only on 127.0.0.1.
 * Meelu is the only client: there is no Postorius or HyperKitty. Injectable fetch for tests.
 */
export class MailmanError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

export interface MailmanMember {
  member_id: string;
  email: string;
  display_name?: string;
  role: 'member' | 'owner' | 'moderator' | 'nonmember';
  delivery_mode?: string;
}

export interface MailmanHeld {
  request_id: number;
  sender: string;
  subject: string;
  reason: string;
  hold_date?: string;
}

export interface MailmanPending {
  token: string;
  email: string;
  display_name?: string;
  token_owner: string;
  when?: string;
}

type Fetch = typeof fetch;

export class Mailman {
  private readonly auth: string;

  constructor(
    private readonly url: string,
    user: string,
    password: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {
    this.auth = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  }

  /** "liste@exemple.fr" → "liste.exemple.fr", Mailman's list id. */
  static listId(address: string): string {
    return address.replace('@', '.');
  }

  async call<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.url}${path}`, {
        method,
        headers: { Authorization: this.auth, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      throw new MailmanError(`Mailman injoignable : ${(e as Error).message}`, 0);
    }
    const text = await res.text();
    const data = (text ? JSON.parse(text) : {}) as T & { description?: string; title?: string };
    if (!res.ok) throw new MailmanError(`Mailman : ${data.description ?? data.title ?? `HTTP ${res.status}`}`, res.status);
    return { status: res.status, data };
  }

  async ensureDomain(domain: string): Promise<void> {
    try {
      await this.call('POST', '/domains', { mail_host: domain });
    } catch (e) {
      // 400 "Duplicate email host" when it already exists.
      if (!(e instanceof MailmanError && e.status === 400)) throw e;
    }
  }

  async createList(address: string): Promise<void> {
    await this.call('POST', '/lists', { fqdn_listname: address });
  }

  async deleteList(address: string): Promise<void> {
    try {
      await this.call('DELETE', `/lists/${Mailman.listId(address)}`);
    } catch (e) {
      if (!(e instanceof MailmanError && e.status === 404)) throw e;
    }
  }

  async getList(address: string): Promise<{ member_count: number; display_name: string }> {
    return (await this.call<{ member_count: number; display_name: string }>('GET', `/lists/${Mailman.listId(address)}`)).data;
  }

  async getConfig(address: string): Promise<Record<string, unknown>> {
    return (await this.call<Record<string, unknown>>('GET', `/lists/${Mailman.listId(address)}/config`)).data;
  }

  async patchConfig(address: string, config: Record<string, unknown>): Promise<void> {
    await this.call('PATCH', `/lists/${Mailman.listId(address)}/config`, config);
  }

  async roster(address: string, role: 'member' | 'owner' | 'moderator'): Promise<MailmanMember[]> {
    const out: MailmanMember[] = [];
    for (let page = 1; page < 1000; page++) {
      const { data } = await this.call<{ entries?: MailmanMember[]; total_size: number }>('GET', `/lists/${Mailman.listId(address)}/roster/${role}?count=500&page=${page}`);
      out.push(...(data.entries ?? []));
      if (out.length >= data.total_size || !data.entries?.length) break;
    }
    return out;
  }

  /**
   * Subscribes an address. With confirm, Mailman e-mails a confirmation link first
   * (double opt-in, for sign-up forms); otherwise the subscription is immediate.
   */
  async subscribe(address: string, email: string, opts: { displayName?: string | undefined; role?: 'member' | 'owner' | 'moderator'; confirm?: boolean; welcome?: boolean }): Promise<{ pending: boolean; token?: string }> {
    const direct = !opts.confirm;
    const { status, data } = await this.call<{ token?: string }>('POST', '/members', {
      list_id: Mailman.listId(address),
      subscriber: email,
      ...(opts.displayName ? { display_name: opts.displayName } : {}),
      role: opts.role ?? 'member',
      pre_verified: direct,
      pre_confirmed: direct,
      pre_approved: true,
      ...(opts.role && opts.role !== 'member' ? {} : { send_welcome_message: opts.welcome ?? direct }),
    });
    return status === 202 ? { pending: true, ...(data.token ? { token: data.token } : {}) } : { pending: false };
  }

  async unsubscribe(address: string, email: string, role: 'member' | 'owner' | 'moderator' = 'member'): Promise<boolean> {
    try {
      const { data } = await this.call<{ member_id: string }>('GET', `/lists/${Mailman.listId(address)}/${role}/${encodeURIComponent(email)}`);
      await this.call('DELETE', `/members/${data.member_id}`);
      return true;
    } catch (e) {
      if (e instanceof MailmanError && e.status === 404) return false;
      throw e;
    }
  }

  async held(address: string): Promise<MailmanHeld[]> {
    const { data } = await this.call<{ entries?: MailmanHeld[] }>('GET', `/lists/${Mailman.listId(address)}/held`);
    return data.entries ?? [];
  }

  async moderate(address: string, requestId: number, action: 'accept' | 'discard' | 'reject'): Promise<void> {
    await this.call('POST', `/lists/${Mailman.listId(address)}/held/${requestId}`, { action });
  }

  async pending(address: string): Promise<MailmanPending[]> {
    const { data } = await this.call<{ entries?: MailmanPending[] }>('GET', `/lists/${Mailman.listId(address)}/requests`);
    return data.entries ?? [];
  }

  async handleRequest(address: string, token: string, action: 'accept' | 'discard' | 'reject'): Promise<void> {
    await this.call('POST', `/lists/${Mailman.listId(address)}/requests/${encodeURIComponent(token)}`, { action });
  }
}
