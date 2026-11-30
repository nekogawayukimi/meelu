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
CHECK_ONLY=0
ADOPT_OK=0
FORCE=0
FIREWALL=auto
WEB_PORT=""
PREFIX=/opt/meelu
NODE_VERSION=22.23.0

log()  { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[!]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m[x]\033[0m %s\n' "$*" >&2; exit 1; }

# ------------------------------------------------------------------ état du système
# Meelu peut s'installer sur un serveur qui n'est pas neuf. Avant toute modification,
# on recense ce qui est déjà là et on classe chaque point :
#   BLOQUANT : incompatible, l'installation s'arrête sauf --force ;
#   REPRIS   : Meelu prend la main dessus (configuration sauvegardée puis remplacée),
#              il faut l'accepter (--adopt ou confirmation) ;
#   INFO     : à savoir, sans action requise.
# Les fonctions d'accès au système sont isolées pour pouvoir être simulées en test.

pkg_installed() { dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q "install ok installed"; }
unit_active()   { systemctl is-active -q "$1" 2>/dev/null; }
sys_file()      { [[ -e "${MEELU_ROOT:-}$1" ]]; }
sys_grep()      { grep -qE "$1" "${MEELU_ROOT:-}$2" 2>/dev/null; }
# Nom du processus qui écoute sur un port TCP (vide si libre).
port_owner()    { ss -ltnpH "sport = :$1" 2>/dev/null | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | head -n1; }
# Ports TCP ouverts sur une adresse autre que la boucle locale.
public_ports()  { ss -ltnH 2>/dev/null | awk '{print $4}' | grep -vE '^(127\.|\[::1\]|::1)' | sed 's/.*://' | sort -un; }
nft_has_rules() { command -v nft >/dev/null && [[ -n "$(nft list ruleset 2>/dev/null | grep -v 'table inet meelu' | grep -E '^table')" ]]; }
mem_mb()        { awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0; }

BLOCK=(); ADOPT=(); INFO=(); STOP_UNITS=(); PURGE_PKGS=()

detect_system() {
  local p owner port web_port allowed
  web_port="${WEB_PORT:-$([[ "$MODE" == prod ]] && echo 443 || echo 8443)}"

  # Suites mail complètes : deux gestionnaires sur la même machine se marchent dessus.
  sys_file /etc/mailinabox.conf && BLOCK+=("Mail-in-a-Box est installé : Meelu ne peut pas cohabiter avec une autre suite mail.")
  sys_file /etc/iredmail-release && BLOCK+=("iRedMail est installé : Meelu ne peut pas cohabiter avec une autre suite mail.")
  sys_file /opt/mailcow-dockerized && BLOCK+=("mailcow est installé (/opt/mailcow-dockerized) : Meelu ne peut pas cohabiter avec une autre suite mail.")

  # Autres serveurs SMTP / IMAP.
  for p in sendmail-bin opensmtpd courier-mta; do
    pkg_installed "$p" && BLOCK+=("Le serveur SMTP $p est installé. Désinstallez-le avant Meelu.")
  done
  for p in courier-imap cyrus-imapd; do
    pkg_installed "$p" && BLOCK+=("Le serveur IMAP $p est installé. Désinstallez-le avant Meelu.")
  done
  for p in exim4-daemon-light exim4-daemon-heavy; do
    if pkg_installed "$p"; then
      ADOPT+=("Exim est installé : il sera désinstallé et remplacé par Postfix (sa configuration est sauvegardée).")
      PURGE_PKGS+=(exim4 exim4-base exim4-config "$p")
    fi
  done

  # Briques déjà présentes que Meelu reconfigure.
  if sys_file /etc/postfix/main.cf && ! sys_grep 'Généré par Meelu' /etc/postfix/main.cf; then
    if sys_grep '^\s*(virtual_|relayhost\s*=\s*\S|smtpd_milters|mydestination\s*=.*\$mydomain)' /etc/postfix/main.cf; then
      ADOPT+=("Postfix est déjà configuré (domaines virtuels, relais ou filtres). Sa configuration sera sauvegardée puis remplacée ; les domaines et boîtes existants ne sont pas importés.")
    else
      INFO+=("Postfix est déjà installé avec une configuration simple : Meelu la remplace (sauvegarde faite).")
    fi
  fi
  if sys_file /etc/dovecot/dovecot.conf && ! sys_file /etc/dovecot/conf.d/99-meelu.conf; then
    ADOPT+=("Dovecot est déjà installé. Meelu ajoute sa configuration, qui prend le dessus sur l'authentification et le stockage existants ; les comptes existants ne sont pas importés.")
  fi
  if sys_file /etc/rspamd/local.d/dkim_signing.conf && ! sys_grep 'Généré par Meelu' /etc/rspamd/local.d/dkim_signing.conf; then
    ADOPT+=("Rspamd signe déjà en DKIM avec sa propre configuration : elle sera remplacée par celle de Meelu.")
  fi
  for p in opendkim opendmarc spamassassin spamd amavis amavisd-new postgrey policyd-spf; do
    if unit_active "$p"; then
      ADOPT+=("Le service $p tourne : il sera arrêté et désactivé (Rspamd assure ce rôle).")
      STOP_UNITS+=("$p")
    fi
  done

  # Ports nécessaires.
  for port in 25 465 587 993; do
    owner="$(port_owner "$port")"
    case "$owner" in ''|master|dovecot|smtpd) ;; *) BLOCK+=("Le port $port est déjà utilisé par « $owner ».") ;; esac
  done
  owner="$(port_owner "$web_port")"
  case "$owner" in
    ''|node|MainThread) ;;
    *) BLOCK+=("Le port $web_port (interface Meelu) est utilisé par « $owner ». Choisissez-en un autre avec --web-port, par exemple 8443.") ;;
  esac
  if [[ "$MODE" == prod ]]; then
    owner="$(port_owner 80)"
    [[ -n "$owner" && "$owner" != node ]] && INFO+=("Le port 80 est utilisé par « $owner » : les certificats devront être validés par DNS (Cloudflare) plutôt que par HTTP.")
    [[ "$web_port" != 443 ]] && INFO+=("L'interface sera sur le port $web_port. La politique MTA-STS doit rester joignable en HTTPS sur 443 : servez https://mta-sts.<domaine>/.well-known/mta-sts.txt via votre serveur web existant (proxy vers Meelu).")
  fi

  # Pare-feu.
  if [[ "$FIREWALL" == auto ]]; then
    if unit_active ufw || unit_active firewalld; then
      FIREWALL=none
      INFO+=("Un pare-feu ($(unit_active ufw && echo ufw || echo firewalld)) est déjà actif : Meelu ne touchera pas au pare-feu. Ouvrez vous-même les ports $([[ "$MODE" == prod ]] && echo "25, 80, 443, 465, 587 et 993" || echo "25, 465, 587 et 993 pour le réseau local").")
    else
      FIREWALL=nftables
    fi
  fi
  if [[ "$FIREWALL" == nftables ]]; then
    allowed=" 22 $SSH_PORT 25 465 587 993 $web_port $([[ "$MODE" == prod ]] && echo '80 443') "
    local blocked=()
    for port in $(public_ports); do
      [[ "$allowed" == *" $port "* ]] || blocked+=("$port")
    done
    ((${#blocked[@]})) && ADOPT+=("Le pare-feu de Meelu refuse par défaut : ces ports aujourd'hui ouverts seront bloqués : ${blocked[*]}. Utilisez --firewall none pour gérer le pare-feu vous-même.")
    nft_has_rules && INFO+=("Des règles nftables/iptables existent déjà : elles sont conservées, la table « meelu » s'y ajoute.")
  fi

  # Bon à savoir.
  sys_file /etc/meelu/meelu.json && INFO+=("Meelu est déjà installé : mise à jour, les données sont conservées.")
  command -v node >/dev/null && ! [[ "$(command -v node)" == "${PREFIX:-/opt/meelu}"/* ]] && INFO+=("Node.js $(node -v 2>/dev/null) est installé sur le système : il n'est pas modifié, Meelu utilise sa propre copie.")
  unit_active redis-server && INFO+=("Redis tourne déjà : Rspamd l'utilisera aussi.")
  [[ -n "$(ls -A "${MEELU_ROOT:-}/var/vmail" 2>/dev/null)" ]] && INFO+=("/var/vmail contient déjà des messages : ils ne sont pas importés.")
  (( $(mem_mb) > 0 && $(mem_mb) < 1500 )) && INFO+=("Mémoire faible ($(mem_mb) Mo) : ClamAV restera désactivé.")
  return 0
}

print_report() {
  local item
  if ((${#BLOCK[@]} + ${#ADOPT[@]} + ${#INFO[@]} == 0)); then
    log "Système propre : rien à signaler."
    return
  fi
  log "État du système"
  for item in "${BLOCK[@]}"; do printf '  \033[31mBLOQUANT\033[0m %s\n' "$item"; done
  for item in "${ADOPT[@]}"; do printf '  \033[33mREPRIS  \033[0m %s\n' "$item"; done
  for item in "${INFO[@]}"; do printf '  INFO     %s\n' "$item"; done
  echo
}

# Sauvegarde de tout ce que Meelu peut modifier, avant la moindre écriture.
backup_existing() {
  local dest paths=() p
  for p in /etc/postfix /etc/dovecot /etc/rspamd /etc/nftables.conf /etc/nftables.d /etc/fail2ban/jail.d /etc/exim4 /etc/opendkim /etc/opendkim.conf /etc/opendmarc.conf; do
    [[ -e "$p" ]] && paths+=("$p")
  done
  ((${#paths[@]})) || return 0
  install -d -m 0700 /var/backups/meelu
  dest="/var/backups/meelu/avant-meelu-$(date +%Y%m%d-%H%M%S).tar.gz"
  tar -czf "$dest" "${paths[@]}" 2>/dev/null
  chmod 0600 "$dest"
  log "Configuration existante sauvegardée : $dest"
}


usage() {
  cat <<USAGE
Usage : install.sh [options]
  --mode prod|local       Mode de fonctionnement (défaut : local)
  --hostname FQDN         Nom d'hôte du serveur mail (ex. mail.exemple.fr)
  --lan CIDR[,CIDR]       Réseaux autorisés en mode local (ex. 192.168.1.0/24)
  --ssh-port PORT         Port SSH à garder ouvert dans le pare-feu (défaut : 22)
  --web-port PORT         Port de l'interface (défaut : 443 en prod, 8443 en local)
  --firewall MODE         auto (défaut), nftables ou none (vous gérez le pare-feu)
  --check                 Analyser le système et afficher le rapport, sans rien modifier
  --adopt                 Accepter que Meelu reprenne les services mail déjà configurés
  --force                 Continuer malgré des conflits bloquants (déconseillé)
  --from-source DIR       Installer depuis un dépôt Meelu local (développement)
  -y, --yes               Ne pas demander de confirmation
USAGE
}

# Les tests chargent les fonctions ci-dessus sans exécuter l'installation.
if [[ "${MEELU_SOURCE_ONLY:-0}" == 1 ]]; then return 0; fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
    --hostname) HOSTNAME_FQDN="$2"; shift 2 ;;
    --lan) LAN="$2"; shift 2 ;;
    --ssh-port) SSH_PORT="$2"; shift 2 ;;
    --from-source) FROM_SOURCE="$(cd "$2" && pwd)"; shift 2 ;;
    --web-port) WEB_PORT="$2"; shift 2 ;;
    --firewall) FIREWALL="$2"; shift 2 ;;
    --check) CHECK_ONLY=1; shift ;;
    --adopt) ADOPT_OK=1; shift ;;
    --force) FORCE=1; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "Option inconnue : $1" ;;
  esac
done

# ------------------------------------------------------------------ vérifications
[[ $CHECK_ONLY -eq 1 || $EUID -eq 0 ]] || die "Lancez ce script en root (sudo)."
[[ "$MODE" == prod || "$MODE" == local ]] || die "--mode doit valoir prod ou local."
[[ "$HOSTNAME_FQDN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] \
  || die "Nom d'hôte invalide : $HOSTNAME_FQDN (il faut un FQDN, ex. mail.exemple.fr)."
[[ "$SSH_PORT" =~ ^[0-9]{1,5}$ ]] || die "Port SSH invalide."
[[ -z "$LAN" || "$LAN" =~ ^[0-9a-fA-F:./,]+$ ]] || die "--lan : liste de réseaux CIDR séparés par des virgules."
[[ -z "$WEB_PORT" || "$WEB_PORT" =~ ^[0-9]{1,5}$ ]] || die "--web-port invalide."
[[ "$FIREWALL" =~ ^(auto|nftables|none)$ ]] || die "--firewall doit valoir auto, nftables ou none."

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

detect_system
print_report
if [[ $CHECK_ONLY -eq 1 ]]; then
  ((${#BLOCK[@]})) && exit 2
  exit 0
fi
if ((${#BLOCK[@]})); then
  [[ $FORCE -eq 1 ]] || die "Conflits bloquants ci-dessus : corrigez-les, ou relancez avec --force si vous savez ce que vous faites."
  warn "--force : installation malgré les conflits. Les services concernés risquent de ne pas démarrer."
fi
if ((${#ADOPT[@]})) && [[ $ADOPT_OK -eq 0 ]]; then
  if [[ -t 0 && $ASSUME_YES -eq 0 ]]; then
    read -r -p "Meelu va reprendre les éléments marqués REPRIS (sauvegarde faite avant). Tapez « reprendre » pour continuer : " ok
    [[ "$ok" == reprendre ]] || exit 1
  else
    die "Des services déjà configurés seraient repris (voir REPRIS ci-dessus). Relancez avec --adopt pour l'accepter."
  fi
fi

log "Installation de Meelu en mode $MODE pour $HOSTNAME_FQDN (pare-feu : $FIREWALL)"
if [[ $ASSUME_YES -eq 0 && -t 0 ]]; then
  read -r -p "Continuer ? [o/N] " ok
  [[ "$ok" =~ ^[oOyY]$ ]] || exit 1
fi
backup_existing

# ------------------------------------------------------------------ paquets
log "Paquets système"
export DEBIAN_FRONTEND=noninteractive
echo "postfix postfix/main_mailer_type select No configuration" | debconf-set-selections
echo "postfix postfix/mailname string $HOSTNAME_FQDN" | debconf-set-selections
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  postfix postfix-sqlite \
  dovecot-core dovecot-imapd dovecot-lmtpd dovecot-sqlite dovecot-sieve \
  rspamd redis-server fail2ban $([[ "$FIREWALL" == nftables ]] && echo nftables) \
  sqlite3 openssl ca-certificates curl xz-utils >/dev/null
if ((${#PURGE_PKGS[@]})); then apt-get purge -y -qq "${PURGE_PKGS[@]}" >/dev/null 2>&1 || true; fi
for unit in "${STOP_UNITS[@]}"; do
  log "Arrêt de $unit (remplacé par Rspamd)"
  systemctl disable -q --now "$unit" || true
done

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
if [[ "$MODE" == prod ]]; then LISTEN_HOST="0.0.0.0"; LISTEN_PORT="${WEB_PORT:-443}"; else LISTEN_HOST="127.0.0.1"; LISTEN_PORT="${WEB_PORT:-8443}"; fi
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
if [[ "$FIREWALL" == nftables ]]; then
  grep -q 'include "/etc/nftables.d/\*.nft"' /etc/nftables.conf 2>/dev/null || echo 'include "/etc/nftables.d/*.nft"' >> /etc/nftables.conf
fi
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
systemctl enable -q --now redis-server fail2ban
[[ "$FIREWALL" == nftables ]] && systemctl enable -q --now nftables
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
runuser -u meelu -- sqlite3 "$DB" "INSERT INTO settings(key,value) VALUES('firewall','$FIREWALL') ON CONFLICT(key) DO UPDATE SET value=excluded.value;"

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
