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

/** Turns a socket error into a message that says what to check on the machine. */
export function describeAgentError(path: string, e: NodeJS.ErrnoException): string {
  const base = `meelu-agent injoignable : ${e.message}`;
  const dir = path.lastIndexOf('/') > 0 ? path.slice(0, path.lastIndexOf('/')) : '/';
  switch (e.code) {
    case 'EACCES':
      return `${base}. Le service meelu n'a pas le droit d'atteindre le socket : il doit être root:meelu 0660 dans un dossier root:meelu 0750 (vérifier avec « ls -ld ${dir} ${path} », puis « systemctl restart meelu-agent »).`;
    case 'ENOENT':
      return `${base}. Le socket n'existe pas : meelu-agent n'est pas démarré (« systemctl status meelu-agent »).`;
    case 'ECONNREFUSED':
      return `${base}. Le socket existe mais personne n'écoute : meelu-agent s'est arrêté (« journalctl -u meelu-agent »).`;
    default:
      return base;
  }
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
      sock.on('error', (e) => done({ ok: false, error: describeAgentError(this.path, e) }));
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
