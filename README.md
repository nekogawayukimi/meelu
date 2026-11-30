# Meelu

Meelu installe et administre un serveur mail Linux complet en une commande : Postfix, Dovecot, Rspamd, pare-feu, DKIM/SPF/DMARC/MTA-STS, avec une interface web d'administration et une API REST pour les applications tierces. Il fonctionne en **mode local** (réseau interne, tests) ou en **mode production** (serveur exposé sur Internet), avec un accent sur la sécurité.

Les fonctions de messagerie côté utilisateur (webmail, lecture, envoi) sont hors périmètre : les boîtes se consultent avec n'importe quel client IMAP/SMTP.

> **État : étapes 1 et 3 à 7.** L'administration des domaines, boîtes, alias, clés API, DKIM, DNS via Cloudflare, les certificats Let's Encrypt et les listes de diffusion (Mailman 3) fonctionnent. Debian 13 (Dovecot 2.4) est pris en charge. L'installeur n'a pas encore été validé sur une vraie machine (voir [Feuille de route](#feuille-de-route)).

## Installation

Sur un Debian 12, Debian 13, Ubuntu 22.04 ou Ubuntu 24.04 tout juste installé, en root (Ubuntu 22.04 ne fournit pas Mailman 3 : les listes de diffusion n'y sont pas disponibles) :

```sh
curl -fsSLO https://github.com/nekogawayukimi/meelu/releases/latest/download/install.sh
curl -fsSLO https://github.com/nekogawayukimi/meelu/releases/latest/download/install.sh.sha256
sha256sum -c install.sh.sha256 && bash install.sh --mode prod --hostname mail.exemple.fr
```

Le script télécharge l'archive de la dernière version publiée (ou `--version vX.Y.Z`) et vérifie sa somme SHA-256. Les mises à jour se font ensuite avec `sudo meelu update` (voir plus bas). Depuis le dépôt, pour le développement : `installer/install.sh --from-source /chemin/du/depot …`.

Le script installe les paquets, crée les comptes système, choisit Node.js (voir ci-dessous), génère la configuration, active le pare-feu, puis affiche un **lien de configuration à usage unique** pour créer le compte administrateur.

| Option | Rôle |
| --- | --- |
| `--mode prod\|local` | Mode de fonctionnement (modifiable ensuite dans Paramètres) |
| `--hostname` | Nom d'hôte du serveur mail (MX, certificat). Il n'a pas à être le DNS inverse de l'IP, voir `--helo-name` |
| `--helo-name` | Nom du DNS inverse (PTR) de l'IP s'il diffère du nom d'hôte : Postfix l'annonce en envoi (HELO). Détecté automatiquement en production quand ce nom pointe bien vers l'IP ; modifiable dans Paramètres |
| `--lan` | Réseaux autorisés à joindre SMTP/IMAP en mode local |
| `--ssh-port` | Port SSH laissé ouvert par le pare-feu |
| `--ui-domain` | Domaine ou sous-domaine de l'interface (ex. `admin.exemple.fr`), publié par un vhost nginx |
| `--proxy auto\|nginx\|none` | `nginx` publie l'interface par nginx (choisi d'office avec `--ui-domain`, ou proposé quand nginx occupe déjà le port 443) |
| `--web-port` | Port de l'interface (défaut 443 en production, 8443 en local) |
| `--firewall auto\|nftables\|none` | `none` si vous gérez vous-même le pare-feu (`auto` choisit `none` quand ufw ou firewalld est actif) |
| `--check` | Analyse le système et affiche le rapport sans rien modifier |
| `--replace` | Applique sans question toutes les actions de remplacement proposées (alias : `--adopt`) |
| `--version vX.Y.Z` | Version publiée à installer (défaut : la dernière) |
| `--node auto\|system\|bundled` | Node.js utilisé : `auto` prend celui du système s'il convient, sinon la copie embarquée ; `system` l'exige ; `bundled` prend toujours la copie embarquée |
| `--from-source DIR` | Compile et installe depuis un dépôt local |
| `--no-lists` | N'installe pas Mailman 3 (pas de listes de diffusion) |
| `--force` | Continue malgré des conflits bloquants (déconseillé) |

### Mise à jour

```sh
sudo meelu update --check     # version installée et dernière version publiée
sudo meelu update             # met à jour vers la dernière version, après confirmation
sudo meelu update --rollback  # revient à la version précédente
```

`meelu update` télécharge l'archive de la nouvelle version et vérifie sa somme SHA-256, puis confie la suite au script de cette nouvelle version, qui sait ce dont elle a besoin (Node.js du système ou copie embarquée, fichiers systemd). Il arrête l'interface, sauvegarde la base dans `/var/backups/meelu/avant-maj-<ancienne>-vers-<nouvelle>-<date>.db`, remplace le code (l'ancien est gardé dans `/opt/meelu/previous`), redémarre les services, vérifie que l'interface répond et réinstalle la configuration (`meelu apply`). Si une étape échoue, l'ancienne version et la base d'avant la mise à jour sont remises en place automatiquement. Le courrier continue d'être reçu et distribué pendant l'opération : seule l'interface s'interrompt quelques secondes.

| Option | Rôle |
| --- | --- |
| `--check` | Affiche la version installée et la dernière publiée, sans rien modifier |
| `--version vX.Y.Z` | Installe cette version plutôt que la dernière |
| `--archive FICHIER` | Installe une archive déjà téléchargée (serveur sans accès à GitHub), vérifiée par `FICHIER.sha256` |
| `--rollback` | Revient à la version précédente ; la base revient à son état d'avant la mise à jour |
| `--force` | Réinstalle la même version ou installe une version plus ancienne |
| `-y`, `--yes` | Pas de confirmation (tâches planifiées) |

`meelu version` affiche la version installée.

### Node.js

Si Node.js est déjà installé sur la machine, Meelu l'utilise au lieu d'embarquer sa propre copie, à trois conditions : version 22 ou plus, installé hors des dossiers personnels (un Node.js installé par nvm dans `/root` ou `/home` est invisible des services confinés) et capable de charger les modules natifs de Meelu (SQLite et argon2). Pour une autre version majeure que celle de la publication (Node.js 24 par exemple), le module SQLite est adapté avec npm à partir du binaire précompilé publié par better-sqlite3. Si rien de cela ne fonctionne, Meelu télécharge sa copie officielle de Node.js 22, vérifiée par somme de contrôle. Le Node.js du système n'est jamais modifié.

Le choix est visible dans `/opt/meelu/NODE_SOURCE` (`system` ou `bundled`), et `/opt/meelu/bin/node` pointe vers le Node.js retenu. `meelu update` refait la vérification à chaque version. Si vous changez de version majeure de Node.js sur la machine, lancez `sudo meelu update --force` pour réadapter les modules (ou revenir à la copie embarquée).

### Serveur déjà utilisé

Meelu peut s'installer sur une machine qui n'est pas neuve. Avant toute modification, l'installeur analyse le système (`--check` pour ne faire que ça) et classe ce qu'il trouve :

- **BLOQUANT** : empêche Meelu de fonctionner tel quel. Autre suite mail (Mail-in-a-Box, iRedMail, mailcow), autre serveur SMTP ou IMAP (Sendmail, OpenSMTPD, Courier, Cyrus), port 25/465/587/993 ou port de l'interface déjà pris par un autre programme.
- **REPRIS** : Meelu peut prendre la main. Exim, Postfix ou Dovecot déjà configurés, OpenDKIM, OpenDMARC, SpamAssassin, Amavis, Postgrey, ports ouverts qui seraient bloqués par le pare-feu de Meelu.

Pour chaque point, l'installeur indique l'action qu'il propose. En interactif, il demande : **tout remplacer**, **choisir un par un** ou **annuler**. En non interactif, `--replace` accepte toutes les actions ; sans lui, l'installation s'arrête.

| Trouvé | Action proposée |
| --- | --- |
| Mail-in-a-Box | arrêt et désactivation de ses services, désactivation de sa configuration (données conservées) |
| iRedMail | arrêt et désactivation d'iredapd, Amavis et SOGo (données conservées) |
| mailcow | `docker compose down` (volumes conservés) |
| Sendmail, OpenSMTPD, Courier, Cyrus, Exim | désinstallation du paquet |
| Postfix, Dovecot, Rspamd déjà configurés | configuration écrasée ; domaines et comptes existants non importés |
| OpenDKIM, OpenDMARC, SpamAssassin, Amavis, Postgrey | arrêt et désactivation (Rspamd les remplace) |
| Port mail pris par un service systemd ou un conteneur | arrêt et désactivation du service, ou arrêt du conteneur sans redémarrage automatique |
| Port 443 pris par nginx | interface publiée par un vhost nginx généré par Meelu ; les autres sites restent en place |
| Port 443 pris par un autre serveur web | interface Meelu placée sur le port 8443, le serveur web reste en place |
| Ports ouverts que le pare-feu Meelu bloquerait | pare-feu laissé tel quel (à vous d'ouvrir les ports mail) |

Un programme qui tient un port mail hors de systemd et de Docker doit être arrêté à la main. Un point bloquant refusé arrête l'installation, sauf avec `--force`. Aucune boîte ni donnée de messagerie n'est supprimée.
- **INFO** : pare-feu ufw/firewalld conservé, Node.js du système utilisé s'il convient (jamais modifié), Redis partagé, port 80 occupé (validation des certificats par DNS), messages déjà présents non importés.

Avant toute écriture, `/etc/postfix`, `/etc/dovecot`, `/etc/rspamd`, la configuration du pare-feu, de fail2ban, d'Exim et d'OpenDKIM sont archivés dans `/var/backups/meelu/avant-meelu-<date>.tar.gz`. Chaque fichier remplacé pour la première fois est aussi conservé à côté, avec le suffixe `.meelu-orig`.

### Publier une version

Pousser une étiquette `vX.Y.Z`, ou créer la version depuis GitHub (« Draft a new release », nouvelle étiquette `vX.Y.Z` sur `main`, « Publish release »), lance `.github/workflows/release.yml` : tests, archives `meelu-linux-amd64.tar.gz` et `meelu-linux-arm64.tar.gz` construites sous Ubuntu 22.04, la glibc la plus ancienne des cibles (`scripts/build-release.sh`), sommes SHA-256, `install.sh`, et publication de la version sur GitHub. Les téléchargements anonymes supposent un dépôt public.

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

## Interface derrière nginx

Avec `--ui-domain admin.exemple.fr` (ou quand nginx occupe déjà le port 443), Meelu écrit `/etc/nginx/conf.d/meelu.conf` : un vhost pour le domaine de l'interface et les `mta-sts.<domaine>`, qui relaie vers Meelu, lequel n'écoute plus qu'en local (127.0.0.1:8443). Sur le port 80, le vhost ne fait que transmettre les validations Let's Encrypt à Meelu et rediriger vers HTTPS : les certificats restent validés par HTTP même avec nginx.

- Le domaine de l'interface se change ensuite dans **Paramètres** : le vhost est régénéré, vérifié (`nginx -t`) puis rechargé par meelu-agent, et le domaine entre dans le certificat Let's Encrypt de Meelu, qui recharge nginx à chaque renouvellement.
- Meelu ne fait confiance qu'à l'adresse transmise par le nginx local (`X-Forwarded-For` remplacé, pas complété) : la liste d'IP autorisées pour l'interface s'applique à l'adresse réelle des visiteurs.
- Le domaine doit pointer vers le serveur (A/AAAA ou CNAME).

## Listes de diffusion

Mailman 3 Core tourne sans interface web propre (ni Postorius ni HyperKitty) : Meelu est son seul client, par l'API REST locale (127.0.0.1:8001, mot de passe aléatoire). Meelu garde la liste des listes dans sa base ; Postfix en déduit les adresses à remettre à Mailman en LMTP (la liste et ses adresses `-request`, `-owner`, `-bounces`, `-confirm`…). Mailman renvoie les messages par 127.0.0.1:25, où Rspamd les signe en DKIM.

- **Types** : discussion (les abonnés écrivent, les autres sont modérés) ou annonce (tout est modéré sauf les expéditeurs autorisés).
- **Inscription** : confirmation par e-mail par défaut ; validation par un modérateur possible. Les applications tierces abonnent par l'API avec double opt-in (`confirm: true`).
- **DMARC** : le `From` des expéditeurs dont le domaine a une politique stricte est réécrit au nom de la liste, pour que les messages ne soient pas rejetés.
- **Pas d'archives web**, conformément au périmètre de Meelu.

## Certificats

Un seul certificat couvre le nom du serveur et `mta-sts.<domaine>` pour chaque domaine actif. L'installeur pose d'abord un certificat signé par une CA interne ; en production, Meelu le remplace par un certificat Let's Encrypt une minute après son démarrage, puis le renouvelle 30 jours avant l'expiration (vérification deux fois par jour).

- **Validation** : DNS-01 quand la zone du nom est dans le compte Cloudflare connecté (enregistrement `_acme-challenge` créé puis supprimé), sinon HTTP-01 sur le port 80, que Meelu sert lui-même (validations et redirection vers HTTPS, rien d'autre). Un `mta-sts.<domaine>` sans son CNAME est simplement laissé hors du certificat jusqu'à sa publication.
- **Mode local** : seule la validation DNS par Cloudflare est possible ; sans elle, la CA interne est conservée.
- **Installation** : la clé est générée par Meelu, transmise une fois à meelu-agent qui vérifie qu'elle correspond au certificat et au nom avant de l'installer (`/etc/meelu/tls/<hôte>/`, l'ancienne paire gardée en `.previous`), puis Postfix et Dovecot sont rechargés et l'interface bascule sans redémarrage.
- **Échecs** : nouvel essai après 1 h, 2 h, 4 h… jusqu'à 24 h, pour rester loin des limites de Let's Encrypt. Le serveur de test de Let's Encrypt peut être choisi dans la page Certificats.
- **MTA-STS** passe en `enforce` dès qu'un certificat Let's Encrypt couvre le serveur en production ; l'identifiant de politique change et l'enregistrement `_mta-sts` est mis à jour dans Cloudflare s'il y existe déjà.

En ligne de commande : `meelu cert` affiche l'état, `meelu cert renew` force une demande.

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

| Étape | Contenu | État |
| --- | --- | --- |
| 1. Fondations | Base, API REST, admin (Argon2id, TOTP), domaines, boîtes, alias, clés API, DKIM double clé, DNS + Cloudflare, agent root, configuration Postfix / Dovecot 2.3 / Rspamd / nftables, interface React, installeur | Fait |
| 1 bis. Installation sur serveur existant | Diagnostic BLOQUANT / REPRIS / INFO, sauvegardes, `--check`, `--replace` avec action proposée pour chaque conflit, `--firewall`, `--web-port` ; fiche API pour Claude | Fait |
| 2. Validation sur vraie machine | Installation complète sur des VM Debian 12, Debian 13, Ubuntu 22.04 et Ubuntu 24.04 (neuves et déjà configurées), envoi et réception réels, corrections | À faire |
| 3. Certificats | Let's Encrypt en HTTP-01 et DNS-01 (Cloudflare), renouvellement automatique, page Certificats, MTA-STS en `enforce` | Fait |
| 4. Listes de diffusion | Mailman 3 Core piloté par Meelu : listes, abonnés, modération, réécriture DMARC, routes API `lists:*`, page Listes | Fait |
| 5. Compatibilité | Dovecot 2.4 (Debian 13), relais sortant authentifié (mot de passe chiffré, fichier root seul), espace utilisé par boîte. Les filtres Sieve des utilisateurs relèvent du client mail, hors périmètre | Fait |
| 6. Supervision | Tableau de bord (file d'attente, compteurs Rspamd, listes noires, expiration du certificat), gestion de la file, bannissements fail2ban, sauvegarde chiffrée et `meelu restore` | Fait |
| 6 bis. Supervision avancée | Rapports DMARC et TLS-RPT, alertes par e-mail, journaux mail dans l'interface, WebAuthn | À faire |
| 7. Distribution | Archives publiées par la CI (amd64, arm64), téléchargement vérifié par l'installeur, `--version`, `meelu update` avec retour arrière automatique | Fait |
| 7 bis. Paquets signés | Paquets `.deb` et dépôt APT signés (clé de signature à fournir), documentation OpenAPI | À faire |

L'API destinée aux applications tierces est décrite pour un assistant dans [docs/meelu-api-pour-claude.md](docs/meelu-api-pour-claude.md).
