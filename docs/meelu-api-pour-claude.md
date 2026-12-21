# Fiche Claude : utiliser l'API Meelu

Cette fiche s'adresse à un assistant (Claude ou autre) qui doit piloter un serveur mail Meelu depuis une application tierce : créer des boîtes, des alias, préparer les DNS d'un domaine. Elle décrit l'API v1 telle qu'implémentée dans `packages/server`. Les listes de diffusion et les certificats n'y figurent pas encore.

## L'essentiel

- **Base** : `https://<hôte du serveur>/api/v1` (ex. `https://mail.exemple.fr/api/v1`). En mode local, l'interface écoute sur `https://127.0.0.1:8443` avec un certificat de la CA interne Meelu.
- **Authentification** : en-tête `Authorization: Bearer mlk_<8 caractères>_<43 caractères>`. La clé est créée par un administrateur dans Meelu (Clés API) et n'est affichée qu'une fois.
- **Format** : JSON en entrée et en sortie (`Content-Type: application/json`). Les dates sont des horodatages Unix en secondes.
- **Portées** : chaque clé n'a que les droits cochés à sa création. Un appel hors portée renvoie `403`.
- **IP** : une clé peut être limitée à des adresses ou plages ; depuis une autre IP, `401`.
- **Débit** : 600 requêtes par minute et par IP par défaut ; au-delà, `429` avec l'en-tête `RateLimit`.

## Règles à suivre

1. **Ne jamais afficher, journaliser ni committer la clé API.** La lire depuis une variable d'environnement ou un coffre de secrets (`MEELU_API_KEY`), jamais en dur dans le code.
2. **Demander confirmation à l'utilisateur avant toute suppression** (`DELETE` sur un domaine, une boîte ou un alias) et avant `POST …/dns/cloudflare/apply`. Supprimer un domaine supprime aussi ses boîtes et alias de la configuration.
3. **Toujours montrer le plan Cloudflare avant de l'appliquer** : appeler d'abord `GET …/dns/cloudflare/plan`, résumer les créations et modifications, puis appliquer seulement après accord.
4. **Mots de passe** : 12 caractères minimum. Générer un mot de passe aléatoire fort (au moins 16 caractères issus d'un générateur cryptographique), le transmettre une seule fois à la personne concernée, ne pas le stocker. Meelu ne le renvoie jamais.
5. **Lire le message d'erreur** : le champ `message` est rédigé pour un humain (en français) et `issues` détaille les champs invalides. Corriger l'entrée plutôt que réessayer à l'identique.
6. **Pas de nouvelle tentative automatique** sur `400`, `401`, `403`, `404`, `409`. Sur `429` ou `502`, attendre puis réessayer au plus deux fois.
7. Les adresses sont normalisées en minuscules par le serveur ; comparer les adresses sans tenir compte de la casse.

## Portées

| Portée | Donne accès à |
| --- | --- |
| `domains:read` | lister et lire les domaines et leurs clés DKIM |
| `domains:write` | créer, supprimer un domaine, faire tourner ses clés DKIM |
| `mailboxes:read` | lister et lire les boîtes |
| `mailboxes:write` | créer, modifier (mot de passe, quota, suspension), supprimer une boîte |
| `aliases:read` | lister et lire les alias |
| `aliases:write` | créer, modifier, supprimer un alias ou un catch-all |
| `lists:read` | lister les listes de diffusion, leurs abonnés, messages et demandes en attente |
| `lists:write` | créer, modifier, supprimer une liste ; abonner, désabonner ; modérer |
| `dns:read` | enregistrements attendus, vérification DNS, plan Cloudflare |
| `dns:write` | appliquer le plan Cloudflare |
| `stats:read` | état des services et compteurs |

Les clés API ne peuvent jamais gérer les clés API, les paramètres du serveur, les certificats, la purge de la file d'attente, les bannissements, les sauvegardes, le jeton Cloudflare ni le journal d'audit : ces actions sont réservées aux administrateurs connectés.

## Erreurs

Toutes les erreurs ont la forme :

```json
{ "error": "validation", "message": "Données invalides", "issues": [{ "path": "password", "message": "Au moins 12 caractères" }] }
```

| Statut | `error` | Cas typique |
| --- | --- | --- |
| 400 | `validation` / `bad_request` | champ manquant ou invalide, domaine non géré par ce serveur |
| 401 | `unauthorized` | clé absente, invalide, expirée, révoquée ou IP non autorisée |
| 403 | `forbidden` | portée manquante |
| 404 | `not_found` | domaine, boîte ou alias inexistant |
| 409 | `conflict` | adresse déjà utilisée (par une boîte ou un alias), domaine déjà présent |
| 429 | — | limite de débit |
| 502 | `cloudflare` | Cloudflare a refusé ou n'a pas répondu (message de Cloudflare inclus) |
| 502 | `mailman` | Mailman 3 a refusé ou n'a pas répondu |
| 503 | `lists_unavailable` | listes de diffusion non activées sur ce serveur (installé avec `--no-lists`) |

## Objets

```ts
interface Domain { id: number; name: string; active: boolean; createdAt: number; mailboxes: number; aliases: number }

interface DkimKey {
  id: number; domainId: number; selector: string;          // ex. "m2026a" (ed25519), "m2026ra" (RSA)
  algorithm: 'ed25519' | 'rsa'; publicKey: string;
  status: 'pending' | 'active' | 'retired'; createdAt: number;
}

interface Mailbox {
  id: number; address: string; name: string;
  quotaMb: number;            // 0 = illimité
  sendOnly: boolean;          // true : envoi SMTP seulement, pas d'IMAP ni de réception
  active: boolean; createdAt: number;
}

interface Alias {
  id: number;
  source: string;             // "info@exemple.fr", ou "@exemple.fr" pour un catch-all
  destinations: string[];     // adresses locales ou externes
  active: boolean; catchAll: boolean; createdAt: number;
}

interface MailingList {
  id: number; address: string; domain: string;
  name: string; description: string;
  kind: 'discussion' | 'announce';      // announce : seuls les allowedSenders publient sans modération
  subscriptionPolicy: 'confirm' | 'confirm_then_moderate' | 'moderate' | 'open';
  allowedSenders: string[];             // publient sans modération (de préférence non abonnés)
  replyToList: boolean;                 // discussion : Reply-To vers la liste
  members: number | null;               // null si Mailman n'a pas répondu
  createdAt: number;
}

interface ListMember { email: string; name: string; role: 'member' | 'owner' | 'moderator' }
interface HeldMessage { id: number; sender: string; subject: string; reason: string; date: string | null }
interface PendingRequest { token: string; email: string; name: string; date: string | null }

interface ExpectedRecord {
  type: 'MX' | 'TXT' | 'CNAME';
  name: string;               // nom complet sans point final
  value: string;              // MX : "<priorité> <hôte>" ; TXT sans guillemets
  purpose: 'mx' | 'spf' | 'dkim' | 'dmarc' | 'mta-sts' | 'tls-rpt' | 'autoconfig';
  match: 'exact' | 'prefix'; prefix?: string;
}

interface RecordCheck extends ExpectedRecord {
  status: 'ok' | 'different' | 'missing' | 'conflict';   // conflict : plusieurs SPF/DMARC publiés
  found: string[];
}
```

## Routes

### Domaines

| Méthode et chemin | Portée | Corps | Réponse |
| --- | --- | --- | --- |
| `GET /domains` | `domains:read` | | `200 Domain[]` |
| `POST /domains` | `domains:write` | `{ "name": "exemple.fr" }` | `201 Domain & { applied }` |
| `GET /domains/{name}` | `domains:read` | | `200 Domain & { dkim: DkimKey[] }` |
| `DELETE /domains/{name}` | `domains:write` | | `204` |
| `POST /domains/{name}/dkim/rotate` | `domains:write` | | `201 DkimKey[]` (nouvelles clés `pending`) |
| `POST /domains/{name}/dkim/promote` | `domains:write` | | `200 { promoted, applied }` |

La création d'un domaine génère deux clés DKIM actives et recharge la configuration mail. `applied` vaut `{ ok, steps[] }` : si `ok` est faux, le domaine est créé mais la configuration n'a pas pu être appliquée sur le serveur ; le signaler à l'utilisateur.

Rotation DKIM : `rotate` crée de nouvelles clés en attente, à publier dans le DNS ; après propagation (au moins 24 h conseillées), `promote` les active et retire les anciennes.

Bloc `.env` DKIM (`POST /domains/{name}/dkim/env`, corps `{ password, algorithm?: "rsa"|"ed25519", selector? }`) : réservé à un administrateur connecté à l'interface, **jamais accessible avec une clé API** (403). Il redemande le mot de passe de l'admin, est limité à 10 essais par 15 min, journalisé (`dkim.env_exported`) et répond `Cache-Control: no-store` avec `{ domain, selector, algorithm, status, env }`. `env` contient `DKIM_SELECTOR`, `DKIM_DOMAIN`, `DKIM_PASSPHRASE=""` et `DKIM_PRIVATE_KEY="…\n…"` (PEM sur une ligne, `\n` développés par dotenv). Par défaut : la clé RSA active. Une app qui envoie par le SMTP de Meelu n'en a pas besoin (Rspamd signe déjà).

### Boîtes

| Méthode et chemin | Portée | Corps | Réponse |
| --- | --- | --- | --- |
| `GET /mailboxes?domain=exemple.fr` | `mailboxes:read` | | `200 Mailbox[]` (filtre facultatif) |
| `POST /mailboxes` | `mailboxes:write` | voir ci-dessous | `201 Mailbox` |
| `GET /mailboxes/{adresse}` | `mailboxes:read` | | `200 Mailbox` |
| `PATCH /mailboxes/{adresse}` | `mailboxes:write` | champs à changer | `200 Mailbox` |
| `DELETE /mailboxes/{adresse}` | `mailboxes:write` | | `204` |

```json
POST /mailboxes
{ "address": "lea@exemple.fr", "name": "Léa Petit", "password": "…16+ caractères…", "quotaMb": 5120, "sendOnly": false }
```

`name` (défaut `""`), `quotaMb` (défaut 5120) et `sendOnly` (défaut `false`) sont facultatifs. Le domaine de l'adresse doit déjà exister.

`PATCH` accepte uniquement `name`, `password`, `quotaMb`, `active`, `sendOnly` (tout autre champ est refusé). Suspendre une boîte : `{ "active": false }` ; elle ne reçoit plus et ne peut plus se connecter, ses messages sont conservés.

### Alias

| Méthode et chemin | Portée | Corps | Réponse |
| --- | --- | --- | --- |
| `GET /aliases?domain=exemple.fr` | `aliases:read` | | `200 Alias[]` |
| `POST /aliases` | `aliases:write` | `{ "source": "info@exemple.fr", "destinations": ["lea@exemple.fr"] }` | `201 Alias` |
| `PATCH /aliases/{source}` | `aliases:write` | `{ "destinations": [...] }` et/ou `{ "active": false }` | `200 Alias` |
| `DELETE /aliases/{source}` | `aliases:write` | | `204` |

Encoder `{source}` dans l'URL (`encodeURIComponent`) : le catch-all `@exemple.fr` devient `%40exemple.fr`. De 1 à 50 destinations. Une adresse ne peut pas être à la fois une boîte et un alias.

### Listes de diffusion

| Méthode et chemin | Portée | Corps | Réponse |
| --- | --- | --- | --- |
| `GET /lists?domain=exemple.fr` | `lists:read` | | `200 MailingList[]` |
| `POST /lists` | `lists:write` | `{ "address": "equipe@exemple.fr", "name": "Équipe", "kind": "discussion", "subscriptionPolicy": "confirm", "allowedSenders": [], "replyToList": false, "owners": ["lea@exemple.fr"] }` | `201 MailingList` |
| `GET /lists/{address}` | `lists:read` | | `200 MailingList` |
| `PATCH /lists/{address}` | `lists:write` | tout ou partie de `name, description, kind, subscriptionPolicy, allowedSenders, replyToList` | `200 MailingList` |
| `DELETE /lists/{address}` | `lists:write` | | `204` (supprime aussi les abonnés) |
| `GET /lists/{address}/members?role=member` | `lists:read` | | `200 ListMember[]` (`role` : `member`, `owner`, `moderator`) |
| `POST /lists/{address}/members` | `lists:write` | `{ "email": "bob@ailleurs.fr", "name": "Bob", "role": "member", "confirm": false }` | `201` abonné, ou `202 { pending: true }` si `confirm` |
| `DELETE /lists/{address}/members/{email}?role=member` | `lists:write` | | `204`, `404` si absent |
| `GET /lists/{address}/held` | `lists:read` | | `200 HeldMessage[]` |
| `POST /lists/{address}/held/{id}` | `lists:write` | `{ "action": "accept" \| "reject" \| "discard" }` | `204` |
| `GET /lists/{address}/requests` | `lists:read` | | `200 PendingRequest[]` (inscriptions à valider) |
| `POST /lists/{address}/requests/{token}` | `lists:write` | `{ "action": "accept" \| "reject" \| "discard" }` | `204` |

Seuls les champs `name` et `address` sont obligatoires à la création ; par défaut une liste est de type discussion avec inscription confirmée par e-mail. L'adresse doit être sur un domaine géré et libre, ainsi que ses adresses de service (`-request`, `-owner`, `-bounces`, `-confirm`, `-join`, `-leave`, `-subscribe`, `-unsubscribe`) : sinon `409`. Un domaine qui porte des listes ne peut pas être supprimé.

`confirm: true` sert aux formulaires d'inscription : Mailman envoie un lien de confirmation (double opt-in) et l'abonné n'apparaît qu'après avoir cliqué. Sans `confirm`, l'ajout est immédiat : ne le faire que si la personne a donné son accord. Pas d'archives web : Meelu n'offre pas de fonctions clientes. Le `From` des expéditeurs dont le domaine publie une politique DMARC stricte est réécrit au nom de la liste.

### DNS

| Méthode et chemin | Portée | Réponse |
| --- | --- | --- |
| `GET /domains/{name}/dns` | `dns:read` | `200 ExpectedRecord[]` |
| `POST /domains/{name}/dns/check` | `dns:read` | `200 RecordCheck[]` (interroge 1.1.1.1 et 9.9.9.9) |
| `GET /domains/{name}/dns/cloudflare/plan` | `dns:read` | `200 { zone, changes, conflicts }` |
| `POST /domains/{name}/dns/cloudflare/apply` | `dns:write` | `200 { zone, applied, changes, conflicts }` |

Les routes Cloudflare demandent qu'un administrateur ait connecté un jeton Cloudflare dans Meelu (sinon `400`). Chaque élément de `changes` a la forme `{ action: "create" | "update", before?, body: { type, name, content, priority?, ttl }, purpose }`. Meelu ne supprime jamais d'enregistrement et ne modifie que les enregistrements mail. Les `conflicts` (par exemple deux enregistrements SPF) ne sont pas corrigés : les signaler à l'utilisateur.

### Système

| Méthode et chemin | Portée | Réponse |
| --- | --- | --- |
| `GET /system/status` | `stats:read` | `200 { hostname, mode, counts: { domains, mailboxes, aliases, lists, apiKeys }, services, agentError? }` |
| `GET /system/queue` | `stats:read` | `200 [{ queue: "active" \| "deferred" \| "hold" …, id, arrival, size, sender, recipients: [{ address, delay_reason? }] }]` |
| `GET /system/spam` | `stats:read` | `200 { scanned, actions: { reject, "add header", greylist, "no action" … }, learned }` (compteurs Rspamd depuis son démarrage) |
| `GET /system/blacklists` | `stats:read` | `200 [{ ip, list, status: "clean" \| "listed" \| "unknown", detail? }]` |
| `GET /system/health` | `stats:read` | `200 { certificate: { names, source, notAfter } \| null }` |
| `GET /mailboxes/usage` | `mailboxes:read` | `200 { "<adresse>": <Mio utilisés> }` |

`services` associe chaque service (`postfix`, `dovecot`, `rspamd`, `redis-server`, `mailman3`, `nftables`, `fail2ban`) à son état systemd (`active`, `inactive`, `failed`…). Il vaut `null` si l'agent système est injoignable, avec la raison dans `agentError`.

## Scénarios

**Mettre un nouveau domaine en service**

1. `POST /domains` avec le nom.
2. `GET /domains/{name}/dns/cloudflare/plan`, montrer le plan à l'utilisateur, puis `POST …/apply` après accord. Sans Cloudflare : `GET /domains/{name}/dns` et donner les enregistrements à publier chez le registrar.
3. Quelques minutes plus tard, `POST /domains/{name}/dns/check` : tous les éléments doivent être `ok`.
4. Créer les boîtes et alias.

**Créer un compte pour un nouvel employé** : vérifier que le domaine existe (`GET /domains/{name}`), générer un mot de passe, `POST /mailboxes`, communiquer l'adresse et le mot de passe à la personne par un canal sûr. En cas de `409`, l'adresse existe déjà comme boîte ou alias : proposer une variante plutôt que d'écraser.

**Inscrire un visiteur à une lettre d'information depuis un site** : clé limitée à `lists:write` (et IP du site autorisée), `POST /lists/{address}/members` avec `confirm: true`. Une réponse `409` signifie déjà abonné : répondre au visiteur comme si l'inscription avait réussi, sans révéler qui est abonné.

**Départ d'un employé** : `PATCH /mailboxes/{adresse}` avec `{ "active": false }`, puis éventuellement un alias de l'ancienne adresse vers un collègue. Ne supprimer la boîte qu'à la demande explicite de l'utilisateur.

## Exemple de client TypeScript

```ts
const BASE = process.env.MEELU_URL!;        // ex. https://mail.exemple.fr/api/v1
const KEY = process.env.MEELU_API_KEY!;     // jamais en dur

export class MeeluError extends Error {
  constructor(public status: number, public code: string, message: string, public issues?: { path: string; message: string }[]) {
    super(message);
  }
}

export async function meelu<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new MeeluError(res.status, data.error ?? 'http', data.message ?? `HTTP ${res.status}`, data.issues);
  return data as T;
}

// Utilisation
await meelu('POST', '/mailboxes', { address: 'lea@exemple.fr', name: 'Léa Petit', password, quotaMb: 5120 });
await meelu('POST', '/aliases', { source: 'contact@exemple.fr', destinations: ['lea@exemple.fr'] });
await meelu('PATCH', `/mailboxes/${encodeURIComponent('lea@exemple.fr')}`, { active: false });
```

En mode local, le certificat est signé par la CA interne de Meelu : ajouter `/etc/meelu/tls/meelu-root-ca.pem` aux autorités de confiance du client (par exemple `NODE_EXTRA_CA_CERTS=/chemin/meelu-root-ca.pem`) plutôt que désactiver la vérification TLS.
