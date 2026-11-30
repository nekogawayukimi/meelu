import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { SecretBox } from './crypto.js';
import { SocketAgent, FakeAgent } from './agentClient.js';
import { createApp } from './app.js';
import { purgeExpiredSessions } from './auth/sessions.js';
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const box = SecretBox.fromFile(cfg.secretKeyPath, process.env.NODE_ENV !== 'production');
const agent = process.env.MEELU_FAKE_AGENT === '1' ? new FakeAgent() : new SocketAgent(cfg.agentSocket);

const app = createApp({ db, cfg, box, agent });
setInterval(() => purgeExpiredSessions(db), 10 * 60 * 1000).unref();

const tls = cfg.tlsCertPath && cfg.tlsKeyPath;
const server = tls
  ? createServer({ cert: readFileSync(cfg.tlsCertPath!), key: readFileSync(cfg.tlsKeyPath!), minVersion: 'TLSv1.2' }, app)
  : app;
server.listen(cfg.listenPort, cfg.listenHost, () => {
  console.log(`Meelu écoute sur ${tls ? 'https' : 'http'}://${cfg.listenHost}:${cfg.listenPort} (mode ${cfg.mode}, ${cfg.hostname})`);
});
