import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { SecretBox } from './crypto.js';
import { SocketAgent, FakeAgent } from './agentClient.js';
import { createApp, createHttpApp, type Ctx } from './app.js';
import { purgeExpiredSessions } from './auth/sessions.js';
import { startRenewalTimer } from './services/certs.js';
import { publicLookup } from './dns/check.js';
import { createServer, type Server as HttpsServer } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { readFileSync, watchFile } from 'node:fs';

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const box = SecretBox.fromFile(cfg.secretKeyPath, process.env.NODE_ENV !== 'production');
const agent = process.env.MEELU_FAKE_AGENT === '1' ? new FakeAgent() : new SocketAgent(cfg.agentSocket);

let https: HttpsServer | undefined;
const ctx: Ctx = {
  db,
  cfg,
  box,
  agent,
  lookup: publicLookup(),
  // A renewed certificate is used for new connections at once, without restarting.
  onTlsChange: (cert, key) => https?.setSecureContext({ cert, key, minVersion: 'TLSv1.2' }),
};
const app = createApp(ctx);
setInterval(() => purgeExpiredSessions(db), 10 * 60 * 1000).unref();

// Behind the local nginx, Meelu speaks plain HTTP on 127.0.0.1 and nginx terminates TLS.
const tls = cfg.proxy !== 'nginx' && cfg.tlsCertPath && cfg.tlsKeyPath;
if (tls) https = createServer({ cert: readFileSync(cfg.tlsCertPath!), key: readFileSync(cfg.tlsKeyPath!), minVersion: 'TLSv1.2' }, app);
(https ?? app).listen(cfg.listenPort, cfg.listenHost, () => {
  console.log(`Meelu écoute sur ${tls ? 'https' : 'http'}://${cfg.listenHost}:${cfg.listenPort} (mode ${cfg.mode}, ${cfg.hostname})`);
});

if (cfg.acmeHttpPort) {
  createHttpServer(createHttpApp(ctx, cfg.listenPort)).listen(cfg.acmeHttpPort, cfg.listenHost, () => {
    console.log(`Validation Let's Encrypt et redirection HTTPS sur le port ${cfg.acmeHttpPort}`);
  });
}
if (cfg.proxy === 'nginx' && cfg.tlsCertPath) startRenewalTimer(ctx);
if (tls) {
  startRenewalTimer(ctx);
  // Also picks up a certificate installed by another process (meelu cert renew).
  watchFile(cfg.tlsCertPath!, { interval: 60_000 }, (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs) return;
    try {
      ctx.onTlsChange!(readFileSync(cfg.tlsCertPath!, 'utf8'), readFileSync(cfg.tlsKeyPath!, 'utf8'));
    } catch (e) {
      console.error('Rechargement du certificat impossible :', e);
    }
  });
}
