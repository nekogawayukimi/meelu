#!/usr/bin/env node
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { SecretBox } from './crypto.js';
import { issueSetupToken } from './routes/auth.js';
import { setSetting } from './settings.js';
import { Mode } from './config.js';
import { SocketAgent } from './agentClient.js';
import { applyMailConfig } from './services/apply.js';
import { publicLookup } from './dns/check.js';
import { currentCertificate, planCertificate, renewIfNeeded, certState } from './services/certs.js';
import type { Ctx } from './app.js';

const [cmd, ...args] = process.argv.slice(2);
const cfg = loadConfig();

switch (cmd) {
  case 'init': {
    // Creates the database and secret key, stores the initial mode. Idempotent.
    const db = openDb(cfg.dbPath);
    SecretBox.fromFile(cfg.secretKeyPath, true);
    if (args[0]) setSetting(db, 'mode', Mode.parse(args[0]));
    console.log(`Base prête : ${cfg.dbPath}`);
    break;
  }
  case 'setup-link': {
    const db = openDb(cfg.dbPath);
    const token = issueSetupToken(db);
    const base = cfg.listenHost === '127.0.0.1' ? `https://127.0.0.1:${cfg.listenPort}` : `https://${cfg.hostname}`;
    console.log(`Lien de configuration (valable 24 h, usage unique) :\n${base}/setup#${token}`);
    break;
  }
  case 'apply': {
    // Regenerates and installs every managed configuration file through meelu-agent.
    const db = openDb(cfg.dbPath);
    const box = SecretBox.fromFile(cfg.secretKeyPath);
    const r = await applyMailConfig(db, cfg, box, new SocketAgent(cfg.agentSocket));
    for (const s of r.steps) console.log(`${s.ok ? 'ok    ' : 'ÉCHEC '} ${s.step}${s.error ? ` : ${s.error}` : ''}`);
    process.exit(r.ok ? 0 : 1);
  }
  case 'cert': {
    // meelu cert : état ; meelu cert renew : demande un certificat Let's Encrypt maintenant.
    const ctx: Ctx = {
      db: openDb(cfg.dbPath),
      cfg,
      box: SecretBox.fromFile(cfg.secretKeyPath),
      agent: new SocketAgent(cfg.agentSocket),
      lookup: publicLookup(),
    };
    if (args[0] === 'renew') {
      const r = await renewIfNeeded(ctx, { force: true, actor: { label: 'cli' } });
      for (const s of r.steps ?? []) console.log(`${s.ok ? 'ok    ' : 'ÉCHEC '} ${s.step}${s.error ? ` : ${s.error}` : ''}`);
      console.log(`${r.action}${r.reason ? ` (${r.reason})` : ''}${r.error ? ` : ${r.error}` : ''}`);
      process.exit(r.action === 'failed' ? 1 : 0);
    }
    const cur = currentCertificate(ctx);
    const plan = await planCertificate(ctx);
    console.log(cur ? `Installé : ${cur.names.join(', ')} — ${cur.issuer} — jusqu'au ${new Date(cur.notAfter * 1000).toLocaleDateString('fr-FR')}` : 'Aucun certificat installé');
    if (plan.blocked) console.log(`Let's Encrypt : ${plan.blocked}`);
    for (const n of plan.names) console.log(`  ${n.name} : ${n.method ?? `non couvert (${n.reason})`}`);
    const st = certState(ctx);
    if (st.lastError) console.log(`Dernière erreur : ${st.lastError}`);
    break;
  }
  default:
    console.log('Usage : meelu <init [prod|local] | setup-link | apply | cert [renew]>');
    process.exit(cmd ? 1 : 0);
}
