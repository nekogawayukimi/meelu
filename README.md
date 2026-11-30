# Meelu

Meelu installe et administre un serveur mail Linux complet en une commande : Postfix, Dovecot, Rspamd, pare-feu, DKIM/SPF/DMARC/MTA-STS, avec une interface web d'administration et une API REST pour les applications tierces. Il fonctionne en **mode local** (réseau interne, tests) ou en **mode production** (serveur exposé sur Internet), avec un accent sur la sécurité.

Les fonctions de messagerie côté utilisateur (webmail, lecture, envoi) sont hors périmètre : les boîtes se consultent avec n'importe quel client IMAP/SMTP.

> **État : étape 1 (fondations).** L'administration des domaines, boîtes, alias, clés API, DKIM et DNS via Cloudflare fonctionne. Les certificats Let's Encrypt, les listes de diffusion (Mailman 3) et Debian 13 arrivent aux étapes suivantes (voir [Feuille de route](#feuille-de-route)).

## Installation

Sur un Debian 12 ou Ubuntu 24.04 tout juste installé, en root :

```sh
git clone https://github.com/nekogawayukimi/meelu.git /root/meelu
/root/meelu/installer/install.sh --from-source /root/meelu --mode local --hostname mail.lan --lan 192.168.1.0/24
```

Le script installe les paquets, crée les comptes système, embarque son propre Node.js 22 (vérifié par somme de contrôle), génère la configuration, active le pare-feu, puis affiche un **lien de configuration à usage unique** pour créer le compte administrateur.

| Option | Rôle |
| --- | --- |
| `--mode prod\|local` | Mode de fonctionnement (modifiable ensuite dans Paramètres) |
| `--hostname` | Nom d'hôte du serveur mail, qui doit correspondre au DNS inverse en production |
| `--lan` | Réseaux autorisés à joindre SMTP/IMAP en mode local |
| `--ssh-port` | Port SSH laissé ouvert par le pare-feu |

Quand des versions seront publiées, la commande deviendra `curl -fsSL https://get.meelu.dev | sudo bash -s -- --mode prod --hostname mail.exemple.fr`.

## Architecture

```
packages/
  server/   Express + TypeScript : API REST /api/v1, sessions admin, génération de configuration
  agent/    meelu-agent, seul processus root : liste fermée d'actions sur un socket Unix
  web/      Interface d'administration React (Vite), servie par le serveur une fois compilée
installer/  install.sh
packaging/  unités systemd durcies
```

- **Postfix** reçoit et envoie (25, 465, 587). Il lit domaines, boîtes et alias directement dans la base Meelu, en lecture seule, via `proxy:sqlite:`.
- **Dovecot** sert IMAP (993 uniquement), authentifie pour Postfix (SASL) et livre en LMTP. Les mots de passe sont des hashes Argon2id lus tels quels (`{ARGON2ID}`).
- **Rspamd** filtre le spam et signe chaque message avec deux clés DKIM (ed25519 et RSA 2048), plus ARC.
- **meelu-core** (service `meelu`, utilisateur non privilégié) garde l'état dans SQLite, expose l'UI et l'API, et prépare les fichiers de configuration.
- **meelu-agent** (root) installe uniquement les fichiers d'une liste fixe, écrit les clés DKIM et recharge les services après un `postfix check` / `doveconf -n` / `rspamadm configtest` / `nft -c` réussi.

Le schéma interactif et les maquettes sont dans les artefacts du projet.

## Sécurité

- Pare-feu nftables en refus par défaut ; en mode local, SMTP/IMAP ne sont ouverts qu'aux réseaux déclarés.
- TLS 1.2 minimum partout, IMAP en clair désactivé, authentification SMTP seulement sur 465/587 chiffrés, expéditeur forcé à l'adresse du compte (`reject_sender_login_mismatch`), DANE sortant si DNSSEC.
- Admins : Argon2id, TOTP, verrouillage après 5 échecs, sessions courtes (cookie `HttpOnly`, `SameSite=Strict`), jeton CSRF, liste d'IP autorisées en production.
- Clés API : affichées une seule fois, stockées hachées, avec portées, IP autorisées et expiration. Elles ne donnent jamais accès aux clés, paramètres ou journal.
- Secrets (clés DKIM, jeton Cloudflare, graines TOTP) chiffrés au repos en AES-256-GCM.
- Journal d'audit en ajout seul, protégé par des triggers SQLite.
- Cloudflare : jeton limité (`Zone.DNS:Edit`, `Zone:Read`). Meelu ne supprime jamais d'enregistrement, ne touche qu'aux enregistrements mail et signale les conflits au lieu de les résoudre.

## Développement

```sh
npm ci
npm test                      # tests du serveur et de l'agent
MEELU_CONFIG=dev.json MEELU_FAKE_AGENT=1 npm run dev:server
npm run dev:web               # http://localhost:5173, API proxifiée
```

`dev.json` minimal : `{"hostname":"mail.example.org","dbPath":"./dev.db","secretKeyPath":"./dev.key","stagingDir":"./staging","listenPort":8443,"secureCookies":false}`. Créez le premier admin avec `npx tsx packages/server/src/cli.ts setup-link`.

## API

Toutes les routes sont sous `/api/v1` et acceptent `Authorization: Bearer mlk_…`.

```sh
curl -X POST https://mail.exemple.fr/api/v1/mailboxes \
  -H "Authorization: Bearer mlk_xxxxxxxx_…" -H "Content-Type: application/json" \
  -d '{"address":"lea@exemple.fr","name":"Léa","password":"une phrase de passe","quotaMb":5120}'
```

| Route | Portée |
| --- | --- |
| `GET/POST /domains`, `GET/DELETE /domains/:name`, `POST /domains/:name/dkim/rotate\|promote` | `domains:read` / `domains:write` |
| `GET/POST /mailboxes`, `GET/PATCH/DELETE /mailboxes/:address` | `mailboxes:read` / `mailboxes:write` |
| `GET/POST /aliases`, `PATCH/DELETE /aliases/:source` | `aliases:read` / `aliases:write` |
| `GET /domains/:name/dns`, `POST …/dns/check`, `GET …/dns/cloudflare/plan` | `dns:read` |
| `POST /domains/:name/dns/cloudflare/apply` | `dns:write` |
| `GET /system/status` | `stats:read` |

## Feuille de route

1. **Fondations** (cette version) : base, API, admin, DKIM, DNS + Cloudflare, agent, configuration Postfix/Dovecot 2.3/Rspamd/nftables, installeur.
2. Certificats Let's Encrypt (HTTP-01 et DNS-01 Cloudflare) et page Certificats.
3. Listes de diffusion avec Mailman 3 Core.
4. Dovecot 2.4 (Debian 13), relais sortant authentifié, rapports DMARC, sauvegardes chiffrées.
5. Paquets `.deb` signés et script `get.meelu.dev`.
