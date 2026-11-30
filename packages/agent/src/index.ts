import { createServer, type Socket } from 'node:net';
import { chmodSync, chownSync, rmSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Request } from './protocol.js';
import { handle, systemRun, systemIds, type Env } from './actions.js';

/**
 * meelu-agent runs as root and listens on a Unix socket that only the `meelu` group can
 * reach (0660 root:meelu). It accepts one JSON request per connection, validates it
 * against a closed schema, and runs a fixed action. It has no network listener.
 */
const SOCKET = process.env.MEELU_AGENT_SOCKET ?? '/run/meelu/agent.sock';
const GROUP = process.env.MEELU_AGENT_GROUP ?? 'meelu';
const env: Env = {
  stagingDir: process.env.MEELU_STAGING_DIR ?? '/var/lib/meelu/staging',
  root: '',
  run: systemRun,
  ids: systemIds,
};

function serve(sock: Socket) {
  let buf = '';
  sock.setTimeout(10_000, () => sock.destroy());
  sock.on('data', (d) => {
    buf += d.toString('utf8');
    if (buf.length > 64 * 1024) return sock.destroy();
    const nl = buf.indexOf('\n');
    if (nl < 0) return;
    sock.setTimeout(120_000);
    let parsed: Request;
    try {
      parsed = Request.parse(JSON.parse(buf.slice(0, nl)));
    } catch {
      sock.end(JSON.stringify({ ok: false, error: 'Requête refusée' }) + '\n');
      return;
    }
    const label = parsed.action === 'reload' ? `reload ${parsed.service}` : parsed.action;
    handle(env, parsed)
      .then((r) => {
        console.log(`${label}: ${r.ok ? 'ok' : r.error}`);
        sock.end(JSON.stringify(r) + '\n');
      })
      .catch((e: Error) => {
        console.error(`${label}: ${e.message}`);
        sock.end(JSON.stringify({ ok: false, error: e.message }) + '\n');
      });
  });
  sock.on('error', () => undefined);
}

async function main() {
  mkdirSync(dirname(SOCKET), { recursive: true, mode: 0o750 });
  rmSync(SOCKET, { force: true });
  const { gid } = await systemIds('root', GROUP);
  // systemd creates /run/meelu as root:root 0750: the meelu group must be able to traverse it
  // to reach the socket.
  chownSync(dirname(SOCKET), 0, gid);
  chmodSync(dirname(SOCKET), 0o750);
  const server = createServer(serve);
  server.listen(SOCKET, () => {
    chmodSync(SOCKET, 0o660);
    chownSync(SOCKET, 0, gid);
    console.log(`meelu-agent prêt sur ${SOCKET}`);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
