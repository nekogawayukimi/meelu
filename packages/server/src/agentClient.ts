import { createConnection } from 'node:net';

/** Actions the privileged agent accepts. Mirrors packages/agent/src/protocol.ts. */
export type AgentRequest =
  | { action: 'status' }
  | { action: 'quota-usage' }
  | { action: 'queue-list' }
  | { action: 'queue-flush' }
  | { action: 'queue-delete'; id: string }
  | { action: 'bans' }
  | { action: 'unban'; jail: 'postfix-sasl' | 'dovecot'; ip: string }
  | { action: 'install-config'; names: string[] }
  | { action: 'write-dkim-key'; domain: string; selector: string; pem: string }
  | { action: 'install-cert'; host: string; fullchain: string; key: string }
  | { action: 'remove-dkim-key'; domain: string; selector: string }
  | { action: 'reload'; service: 'postfix' | 'dovecot' | 'rspamd' | 'nftables' | 'nginx' };

export type AgentResponse = { ok: true; data?: unknown } | { ok: false; error: string };

export interface Agent {
  call(req: AgentRequest): Promise<AgentResponse>;
}

/** Line-delimited JSON over the agent's Unix socket, one request per connection. */
export class SocketAgent implements Agent {
  constructor(
    private readonly path: string,
    private readonly timeoutMs = 30000,
  ) {}

  call(req: AgentRequest): Promise<AgentResponse> {
    return new Promise((resolve) => {
      const sock = createConnection(this.path);
      let buf = '';
      const done = (r: AgentResponse) => {
        sock.destroy();
        resolve(r);
      };
      sock.setTimeout(this.timeoutMs, () => done({ ok: false, error: 'Délai dépassé en attendant meelu-agent' }));
      sock.on('error', (e) => done({ ok: false, error: `meelu-agent injoignable : ${e.message}` }));
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          try {
            done(JSON.parse(buf.slice(0, nl)) as AgentResponse);
          } catch {
            done({ ok: false, error: 'Réponse invalide de meelu-agent' });
          }
        }
      });
      sock.on('connect', () => sock.write(JSON.stringify(req) + '\n'));
    });
  }
}

/** Used in development and tests: records calls and always succeeds. */
export class FakeAgent implements Agent {
  calls: AgentRequest[] = [];
  async call(req: AgentRequest): Promise<AgentResponse> {
    this.calls.push(req);
    if (req.action === 'status') return { ok: true, data: { services: {} } };
    return { ok: true };
  }
}
