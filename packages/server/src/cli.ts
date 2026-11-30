#!/usr/bin/env node
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { SecretBox } from './crypto.js';
import { issueSetupToken } from './routes/auth.js';
import { setSetting } from './settings.js';
import { Mode } from './config.js';
import { SocketAgent } from './agentClient.js';
import { applyMailConfig, uiHostname } from './services/apply.js';
import { publicLookup } from './dns/check.js';
import { currentCertificate, planCertificate, renewIfNeeded, certState } from './services/certs.js';
import type { Ctx } from './app.js';
import { decryptBackup } from './services/backup.js';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';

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
    const base =
      cfg.proxy === 'nginx'
        ? `https://${uiHostname(db, cfg)}`
        : cfg.listenHost === '127.0.0.1'
          ? `https://127.0.0.1:${cfg.listenPort}`
          : `https://${cfg.hostname}${cfg.listenPort === 443 ? '' : `:${cfg.listenPort}`}`;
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
  case 'restore': {
    // meelu restore <fichier.meelubk> : à lancer service meelu arrêté (systemctl stop meelu).
    if (!args[0]) {
      console.log('Usage : meelu restore <fichier.meelubk>   (arrêtez d’abord le service : systemctl stop meelu)');
      process.exit(1);
    }
    const passphrase =
      process.env.MEELU_BACKUP_PASSPHRASE ?? (await createInterface({ input: process.stdin, output: process.stdout }).question('Phrase de passe de la sauvegarde : '));
    const content = decryptBackup(readFileSync(args[0]), passphrase.trim());
    const tmp = `${cfg.dbPath}.restore-tmp`;
    writeFileSync(tmp, Buffer.from(content.db, 'base64'), { mode: 0o640 });
    renameSync(tmp, cfg.dbPath);
    console.log(`Base restaurée (sauvegarde de ${content.hostname} du ${new Date(content.createdAt * 1000).toLocaleString('fr-FR')}).`);
    let sameKey = false;
    try {
      sameKey = readFileSync(cfg.secretKeyPath, 'utf8').trim() === content.secretKey;
    } catch {
      /* clé absente ou illisible */
    }
    if (!sameKey) {
      const keyFile = join(dirname(cfg.dbPath), 'restored-secret.key');
      writeFileSync(keyFile, `${content.secretKey}\n`, { mode: 0o400 });
      console.log(`La clé secrète diffère. En root : install -o meelu -g meelu -m 0400 ${keyFile} ${cfg.secretKeyPath} && rm ${keyFile}`);
    }
    console.log('Ensuite : systemctl start meelu, puis meelu apply pour réinstaller la configuration et les clés DKIM.');
    break;
  }
  default:
    console.log('Usage : meelu <init [prod|local] | setup-link | apply | cert [renew] | restore <fichier> | update [--check|--rollback] | version>');
    process.exit(cmd ? 1 : 0);
}
