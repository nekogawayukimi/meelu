#!/usr/bin/env bash
# Meelu : installation d'un serveur mail complet en une commande.
#
#   curl -fsSL https://get.meelu.dev | sudo bash -s -- --mode prod --hostname mail.exemple.fr
#
# Le script est idempotent : le relancer met à jour sans perdre les données.
set -euo pipefail

MODE=local
HOSTNAME_FQDN="$(hostname -f 2>/dev/null || hostname)"
LAN=""
SSH_PORT=22
FROM_SOURCE=""
ASSUME_YES=0
PREFIX=/opt/meelu
NODE_VERSION=22.23.0

log()  { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[!]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m[x]\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<USAGE
Usage : install.sh [options]
  --mode prod|local       Mode de fonctionnement (défaut : local)
  --hostname FQDN         Nom d'hôte du serveur mail (ex. mail.exemple.fr)
  --lan CIDR[,CIDR]       Réseaux autorisés en mode local (ex. 192.168.1.0/24)
  --ssh-port PORT         Port SSH à garder ouvert dans le pare-feu (défaut : 22)
  --from-source DIR       Installer depuis un dépôt Meelu local (développement)
  -y, --yes               Ne pas demander de confirmation
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
    --hostname) HOSTNAME_FQDN="$2"; shift 2 ;;
    --lan) LAN="$2"; shift 2 ;;
    --ssh-port) SSH_PORT="$2"; shift 2 ;;
    --from-source) FROM_SOURCE="$(cd "$2" && pwd)"; shift 2 ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "Option inconnue : $1" ;;
  esac
done

# ------------------------------------------------------------------ vérifications
[[ $EUID -eq 0 ]] || die "Lancez ce script en root (sudo)."
[[ "$MODE" == prod || "$MODE" == local ]] || die "--mode doit valoir prod ou local."
[[ "$HOSTNAME_FQDN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] \
  || die "Nom d'hôte invalide : $HOSTNAME_FQDN (il faut un FQDN, ex. mail.exemple.fr)."
[[ "$SSH_PORT" =~ ^[0-9]{1,5}$ ]] || die "Port SSH invalide."
[[ -z "$LAN" || "$LAN" =~ ^[0-9a-fA-F:./,]+$ ]] || die "--lan : liste de réseaux CIDR séparés par des virgules."

. /etc/os-release
case "${ID}:${VERSION_ID}" in
  debian:12|ubuntu:24.04) ;;
  debian:13) die "Debian 13 embarque Dovecot 2.4, dont la configuration n'est pas encore générée par Meelu. Utilisez Debian 12 ou Ubuntu 24.04 pour l'instant." ;;
  *) die "Système non pris en charge : ${PRETTY_NAME}. Cibles : Debian 12, Ubuntu 24.04 (Debian 13 bientôt)." ;;
esac

ARCH="$(dpkg --print-architecture)"
case "$ARCH" in amd64) NODE_ARCH=x64 ;; arm64) NODE_ARCH=arm64 ;; *) die "Architecture non prise en charge : $ARCH" ;; esac

if [[ "$MODE" == prod ]]; then
  PUBLIC_IP="$(curl -fsS4 --max-time 5 https://api.ipify.org || true)"
  if [[ -n "$PUBLIC_IP" ]]; then
    PTR="$(getent hosts "$PUBLIC_IP" | awk '{print $2}' || true)"
    [[ "$PTR" == "$HOSTNAME_FQDN" ]] \
      || warn "Le DNS inverse de $PUBLIC_IP est « ${PTR:-absent} » et non $HOSTNAME_FQDN : demandez la correction à votre hébergeur, sinon vos messages iront en spam."
  fi
fi

log "Installation de Meelu en mode $MODE pour $HOSTNAME_FQDN"
if [[ $ASSUME_YES -eq 0 && -t 0 ]]; then
  read -r -p "Continuer ? [o/N] " ok
  [[ "$ok" =~ ^[oOyY]$ ]] || exit 1
fi

# ------------------------------------------------------------------ paquets
log "Paquets système"
export DEBIAN_FRONTEND=noninteractive
echo "postfix postfix/main_mailer_type select No configuration" | debconf-set-selections
echo "postfix postfix/mailname string $HOSTNAME_FQDN" | debconf-set-selections
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  postfix postfix-sqlite \
  dovecot-core dovecot-imapd dovecot-lmtpd dovecot-sqlite dovecot-sieve \
  rspamd redis-server nftables fail2ban \
  sqlite3 openssl ca-certificates curl xz-utils >/dev/null
apt-get purge -y -qq exim4 exim4-base exim4-daemon-light >/dev/null 2>&1 || true

# ------------------------------------------------------------------ comptes et dossiers
log "Comptes système et dossiers"
getent group meelu >/dev/null || groupadd --system meelu
getent group meelu-mail >/dev/null || groupadd --system meelu-mail
id meelu >/dev/null 2>&1 || useradd --system --gid meelu --groups meelu-mail --home-dir /var/lib/meelu --shell /usr/sbin/nologin meelu
id vmail >/dev/null 2>&1 || useradd --system --user-group --home-dir /var/vmail --shell /usr/sbin/nologin vmail
# Postfix (proxymap) et Dovecot lisent la base en lecture seule via le groupe meelu-mail.
usermod -aG meelu-mail postfix
usermod -aG meelu-mail dovecot

install -d -m 0750 -o root -g meelu /etc/meelu
install -d -m 0755 -o root -g root /etc/meelu/tls
install -d -m 0750 -o meelu -g meelu-mail /var/lib/meelu
install -d -m 0700 -o meelu -g meelu /var/lib/meelu/staging
install -d -m 0770 -o vmail -g vmail /var/vmail
install -d -m 0750 -o _rspamd -g _rspamd /var/lib/rspamd/dkim
install -d -m 0755 /etc/postfix/meelu /etc/nftables.d /etc/rspamd/local.d

# ------------------------------------------------------------------ Node.js embarqué
NODE_DIR="${PREFIX:?}/node"
if [[ ! -x "$NODE_DIR/bin/node" || "$("$NODE_DIR/bin/node" -v)" != "v$NODE_VERSION" ]]; then
  log "Node.js $NODE_VERSION (embarqué, indépendant de la distribution)"
  tmp="$(mktemp -d)"
  base="https://nodejs.org/dist/v$NODE_VERSION"
  file="node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c --quiet) || die "Somme de contrôle Node.js invalide."
  rm -rf "${NODE_DIR:?}"
  install -d "$NODE_DIR"
  tar -xJf "$tmp/$file" -C "$NODE_DIR" --strip-components=1
  rm -rf "${tmp:?}"
fi
export PATH="$NODE_DIR/bin:$PATH"

# ------------------------------------------------------------------ Meelu
[[ -n "$FROM_SOURCE" ]] || die "Aucune version publiée pour l'instant : utilisez --from-source <dossier du dépôt meelu>."
log "Compilation de Meelu depuis $FROM_SOURCE"
(cd "$FROM_SOURCE" && npm ci --no-audit --no-fund && npm run build)
for pkg in server agent; do
  rm -rf "${PREFIX:?}/${pkg:?}"
  install -d "$PREFIX/$pkg"
  cp -r "$FROM_SOURCE/packages/$pkg/dist" "$FROM_SOURCE/packages/$pkg/package.json" "$PREFIX/$pkg/"
  (cd "$PREFIX/$pkg" && npm install --omit=dev --no-audit --no-fund --no-package-lock >/dev/null)
done
rm -rf "${PREFIX:?}/web"
cp -r "$FROM_SOURCE/packages/web/dist" "$PREFIX/web"
install -d "$PREFIX/packaging"
cp -r "$FROM_SOURCE/packaging/systemd" "$PREFIX/packaging/"

cat > /usr/local/bin/meelu <<WRAP
#!/bin/sh
exec runuser -u meelu -- env MEELU_CONFIG=/etc/meelu/meelu.json NODE_ENV=production $NODE_DIR/bin/node $PREFIX/server/dist/cli.js "\$@"
WRAP
chmod 0755 /usr/local/bin/meelu

# ------------------------------------------------------------------ configuration Meelu
if [[ "$MODE" == prod ]]; then LISTEN_HOST="0.0.0.0"; LISTEN_PORT=443; else LISTEN_HOST="127.0.0.1"; LISTEN_PORT=8443; fi
CERT_DIR="/etc/meelu/tls/$HOSTNAME_FQDN"
if [[ ! -f /etc/meelu/meelu.json ]]; then
  cat > /etc/meelu/meelu.json <<JSON
{
  "hostname": "$HOSTNAME_FQDN",
  "mode": "$MODE",
  "listenHost": "$LISTEN_HOST",
  "listenPort": $LISTEN_PORT,
  "dbPath": "/var/lib/meelu/meelu.db",
  "secretKeyPath": "/etc/meelu/secret.key",
  "agentSocket": "/run/meelu/agent.sock",
  "stagingDir": "/var/lib/meelu/staging",
  "webDir": "$PREFIX/web",
  "tlsCertPath": "$CERT_DIR/fullchain.pem",
  "tlsKeyPath": "$CERT_DIR/privkey.pem"
}
JSON
  chown root:meelu /etc/meelu/meelu.json
  chmod 0640 /etc/meelu/meelu.json
fi
if [[ ! -f /etc/meelu/secret.key ]]; then
  head -c 32 /dev/urandom | base64 > /etc/meelu/secret.key
  chown meelu:meelu /etc/meelu/secret.key
  chmod 0400 /etc/meelu/secret.key
fi

# ------------------------------------------------------------------ certificat initial
# Une CA interne signe le certificat du serveur. En mode local, sa racine est à importer
# sur les postes. En production, ce certificat est provisoire : il sera remplacé par
# Let's Encrypt (étape suivante du développement de Meelu).
if [[ ! -f "$CERT_DIR/fullchain.pem" ]]; then
  log "Certificat TLS initial"
  install -d -m 0750 -o root -g meelu-mail "$CERT_DIR"
  CA=/etc/meelu/tls/ca
  if [[ ! -f "$CA/ca.pem" ]]; then
    install -d -m 0700 "$CA"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
      -subj "/CN=Meelu CA interne ($HOSTNAME_FQDN)" -keyout "$CA/ca.key" -out "$CA/ca.pem" 2>/dev/null
    install -m 0644 "$CA/ca.pem" /etc/meelu/tls/meelu-root-ca.pem
  fi
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$HOSTNAME_FQDN" \
    -keyout "$CERT_DIR/privkey.pem" -out "$CERT_DIR/req.csr" 2>/dev/null
  openssl x509 -req -in "$CERT_DIR/req.csr" -CA "$CA/ca.pem" -CAkey "$CA/ca.key" -CAcreateserial -days 397 \
    -extfile <(printf "subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth" "$HOSTNAME_FQDN") -out "$CERT_DIR/cert.pem" 2>/dev/null
  cat "$CERT_DIR/cert.pem" "$CA/ca.pem" > "$CERT_DIR/fullchain.pem"
  rm -f "$CERT_DIR/req.csr"
  chgrp meelu-mail "$CERT_DIR"/*.pem
  chmod 0640 "$CERT_DIR"/*.pem
fi

# ------------------------------------------------------------------ pare-feu et fail2ban
grep -q 'include "/etc/nftables.d/\*.nft"' /etc/nftables.conf 2>/dev/null || echo 'include "/etc/nftables.d/*.nft"' >> /etc/nftables.conf
cat > /etc/fail2ban/jail.d/meelu.conf <<'JAIL'
[DEFAULT]
backend = systemd
bantime = 24h
findtime = 1h
maxretry = 8

[postfix-sasl]
enabled = true

[dovecot]
enabled = true
JAIL

# ------------------------------------------------------------------ services
log "Services"
install -m 0644 "$PREFIX/packaging/systemd/meelu.service" /etc/systemd/system/meelu.service
install -m 0644 "$PREFIX/packaging/systemd/meelu-agent.service" /etc/systemd/system/meelu-agent.service
systemctl daemon-reload
systemctl enable -q --now nftables redis-server fail2ban
systemctl enable -q --now meelu-agent

meelu init "$MODE" >/dev/null
DB=/var/lib/meelu/meelu.db
chgrp meelu-mail "$DB"
chmod 0640 "$DB"
if [[ -n "$LAN" ]]; then
  json="[$(echo "$LAN" | sed 's/[^,]*/"&"/g')]"
  runuser -u meelu -- sqlite3 "$DB" "INSERT INTO settings(key,value) VALUES('lan_networks','$json') ON CONFLICT(key) DO UPDATE SET value=excluded.value;"
fi
runuser -u meelu -- sqlite3 "$DB" "INSERT INTO settings(key,value) VALUES('ssh_port','$SSH_PORT') ON CONFLICT(key) DO UPDATE SET value=excluded.value;"

log "Configuration de Postfix, Dovecot, Rspamd et du pare-feu"
meelu apply
systemctl enable -q --now meelu
systemctl restart postfix dovecot rspamd

# ------------------------------------------------------------------ fin
echo
log "Meelu est installé."
if [[ "$(runuser -u meelu -- sqlite3 "$DB" 'SELECT COUNT(*) FROM admins')" == 0 ]]; then
  meelu setup-link
  if [[ "$MODE" == local ]]; then
    echo "Depuis votre poste : ssh -L 8443:127.0.0.1:8443 <serveur>, puis ouvrez le lien ci-dessus."
  fi
fi
if [[ "$MODE" == local ]]; then
  echo "Racine de la CA interne à importer sur vos postes : /etc/meelu/tls/meelu-root-ca.pem"
fi
