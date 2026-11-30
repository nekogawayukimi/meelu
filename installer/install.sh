#!/usr/bin/env bash
# Meelu : installation d'un serveur mail complet en une commande.
#
#   curl -fsSLO https://github.com/nekogawayukimi/meelu/releases/latest/download/install.sh
#   sudo bash install.sh --mode prod --hostname mail.exemple.fr
#
# Le script est idempotent : le relancer réapplique l'installation sans perdre les données.
# Pour les mises à jour, préférez « sudo meelu update ».
set -euo pipefail

MODE=local
HOSTNAME_FQDN="$(hostname -f 2>/dev/null || hostname)"
LAN=""
SSH_PORT=22
FROM_SOURCE=""
RELEASE="latest"
REPO_URL="https://github.com/nekogawayukimi/meelu"
LISTS=1
ASSUME_YES=0
CHECK_ONLY=0
REPLACE=0
FORCE=0
FIREWALL=auto
WEB_PORT=""
PROXY=auto
UI_DOMAIN=""
HELO_NAME=""
PREFIX=/opt/meelu
NODE_VERSION=22.23.0
NODE_MODE=auto

log()  { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[!]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m[x]\033[0m %s\n' "$*" >&2; exit 1; }

# ------------------------------------------------------------------ état du système
# Meelu peut s'installer sur un serveur qui n'est pas neuf. Avant toute modification,
# on recense ce qui est déjà là et on classe chaque point :
#   BLOQUANT : incompatible en l'état ;
#   REPRIS   : Meelu peut prendre la main (configuration sauvegardée puis remplacée) ;
#   INFO     : à savoir, sans action requise.
# Chaque point porte si possible une action de remplacement (désinstaller, arrêter, écraser),
# acceptée en bloc (--replace) ou une par une. Un point bloquant refusé arrête tout, sauf --force.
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

BLOCK=(); BLOCK_FIXD=(); BLOCK_FIXC=()
ADOPT=(); ADOPT_FIXD=(); ADOPT_FIXC=()
INFO=()
RUN_FIXES=()

# add_block|add_adopt "message" ["action proposée" "commande interne"]
# Node.js du système, s'il peut faire tourner Meelu : version 22 ou plus, installé hors des
# dossiers personnels (masqués aux services confinés, comme avec nvm). Résultat dans SYS_NODE,
# ou la raison du refus dans NODE_WHY.
system_node() {
  local p v
  SYS_NODE=""; NODE_WHY=""
  p="$(command -v node 2>/dev/null)" || { NODE_WHY="absent"; return 1; }
  p="$(readlink -f "$p")"
  [[ "$p" == "${PREFIX:-/opt/meelu}"/* ]] && { NODE_WHY="absent"; return 1; }
  case "$p" in
    /home/*|/root/*|/tmp/*|/var/tmp/*|/run/*)
      NODE_WHY="installé dans $p, dossier invisible des services confinés (nvm ?)"; return 1 ;;
  esac
  v="$("$p" -p 'process.versions.node' 2>/dev/null)" || { NODE_WHY="$p ne démarre pas"; return 1; }
  (( ${v%%.*} >= 22 )) || { NODE_WHY="version $v trop ancienne (22 minimum)"; return 1; }
  SYS_NODE="$p"
}
# Les modules natifs de Meelu (SQLite, argon2) se chargent-ils avec ce Node.js ?
node_compatible() {
  "$1" -e 'const d = process.argv[1] + "/node_modules/";
    new (require(d + "better-sqlite3"))(":memory:").close(); require(d + "@node-rs/argon2");' "$2" >/dev/null 2>&1
}
# Adapte le module SQLite à une autre version majeure de Node.js (binaire précompilé publié par
# better-sqlite3, récupéré par npm), dans une copie remise en place seulement si elle se charge.
adapt_modules() {
  local node="$1" dir="$2" npm tmp
  npm="$(dirname "$node")/npm"
  [[ -x "$npm" ]] || npm="$(command -v npm)" || return 1
  tmp="$(mktemp -d "$dir.adapt-XXXXXX")"
  cp -a "$dir/." "$tmp/"
  if (cd "$tmp" && PATH="$(dirname "$node"):$PATH" "$npm" rebuild better-sqlite3 --no-audit --no-fund >/dev/null 2>&1) \
    && node_compatible "$node" "$tmp"; then
    rm -rf "${dir:?}"; mv "$tmp" "$dir"; return 0
  fi
  rm -rf "${tmp:?}"; return 1
}

add_block() { BLOCK+=("$1"); BLOCK_FIXD+=("${2:-}"); BLOCK_FIXC+=("${3:-}"); }
add_adopt() { ADOPT+=("$1"); ADOPT_FIXD+=("${2:-}"); ADOPT_FIXC+=("${3:-}"); }

# Unité systemd ou conteneur Docker derrière un port : « unit:nginx.service », « docker:mailcow-postfix-1 » ou vide.
port_holder() {
  local pid unit names
  pid="$(ss -ltnpH "sport = :$1" 2>/dev/null | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -n1)"
  [[ -n "$pid" ]] || return 0
  if [[ "$(port_owner "$1")" == docker-proxy ]] && command -v docker >/dev/null; then
    names="$(docker ps --filter "publish=$1" --format '{{.Names}}' 2>/dev/null | paste -sd, -)"
    [[ -n "$names" ]] && { echo "docker:$names"; return 0; }
  fi
  unit="$(ps -o unit= -p "$pid" 2>/dev/null | tr -d ' ')"
  [[ -n "$unit" && "$unit" != -* && "$unit" != init.scope && "$unit" != *session-*.scope ]] && echo "unit:$unit"
  return 0
}

detect_system() {
  local p owner holder port web_port allowed unit
  web_port="${WEB_PORT:-$([[ "$MODE" == prod ]] && echo 443 || echo 8443)}"

  # Suites mail complètes. On ne supprime jamais leurs données (boîtes, bases, volumes Docker) :
  # on arrête leurs services pour libérer la place, leur configuration reste archivée.
  sys_file /etc/mailinabox.conf && add_block "Mail-in-a-Box est installé." \
    "arrêter et désactiver ses services (mailinabox, spampd, postgrey, opendkim, opendmarc) ; ses boîtes et son DNS (nsd) ne sont pas supprimés" "fix_miab"
  sys_file /etc/iredmail-release && add_block "iRedMail est installé." \
    "arrêter et désactiver ses services (iredapd, amavis, sogo) ; ses boîtes et sa base MariaDB ne sont pas supprimées" "fix_iredmail"
  sys_file /opt/mailcow-dockerized && add_block "mailcow est installé (/opt/mailcow-dockerized)." \
    "arrêter ses conteneurs (docker compose down, volumes de données conservés)" "fix_mailcow"

  # Autres serveurs SMTP / IMAP : désinstallables (leur configuration est dans la sauvegarde).
  for p in sendmail-bin opensmtpd courier-mta; do
    pkg_installed "$p" && add_block "Le serveur SMTP $p est installé." "le désinstaller" "fix_purge $p"
  done
  for p in courier-imap cyrus-imapd; do
    pkg_installed "$p" && add_block "Le serveur IMAP $p est installé." "le désinstaller" "fix_purge $p"
  done
  for p in exim4-daemon-light exim4-daemon-heavy; do
    pkg_installed "$p" && add_adopt "Exim est installé." "le désinstaller (Postfix le remplace)" "fix_purge exim4 exim4-base exim4-config $p"
  done

  # Briques déjà présentes : Meelu écrase leur configuration (sauvegardée avant).
  if sys_file /etc/postfix/main.cf && ! sys_grep 'Généré par Meelu' /etc/postfix/main.cf; then
    if sys_grep '^\s*(virtual_|relayhost\s*=\s*\S|smtpd_milters|mydestination\s*=.*\$mydomain)' /etc/postfix/main.cf; then
      add_adopt "Postfix est déjà configuré (domaines virtuels, relais ou filtres)." "écraser sa configuration ; les domaines et boîtes existants ne sont pas importés"
    else
      INFO+=("Postfix est déjà installé avec une configuration simple : Meelu la remplace (sauvegarde faite).")
    fi
  fi
  if sys_file /etc/dovecot/dovecot.conf && ! sys_file /etc/dovecot/conf.d/99-meelu.conf; then
    add_adopt "Dovecot est déjà installé." "écraser son authentification et son stockage ; les comptes existants ne sont pas importés"
  fi
  if sys_file /etc/rspamd/local.d/dkim_signing.conf && ! sys_grep 'Généré par Meelu' /etc/rspamd/local.d/dkim_signing.conf; then
    add_adopt "Rspamd signe déjà en DKIM avec sa propre configuration." "écraser cette configuration"
  fi
  for p in opendkim opendmarc spamassassin spamd amavis amavisd-new postgrey policyd-spf; do
    unit_active "$p" && add_adopt "Le service $p tourne (Rspamd assure ce rôle)." "l'arrêter et le désactiver" "fix_stop $p"
  done
  if [[ ${LISTS:-1} -eq 1 ]] && sys_file /etc/mailman3/mailman.cfg && ! sys_grep 'Meelu' /etc/mailman3/mailman.cfg; then
    add_adopt "Mailman 3 est déjà configuré." "remplacer son API et son raccordement à Postfix ; ses listes existantes ne sont pas gérées par Meelu"
  fi
  sys_file /etc/mailman/mm_cfg.py && INFO+=("Mailman 2 est présent : il n'est pas modifié ; ses listes ne sont pas reprises.")

  # Ports nécessaires : on propose d'arrêter ce qui les occupe.
  for port in 25 465 587 993; do
    owner="$(port_owner "$port")"
    case "$owner" in
      ''|master|dovecot|smtpd) ;;
      *)
        holder="$(port_holder "$port")"
        case "$holder" in
          unit:*) add_block "Le port $port est utilisé par « $owner »." "arrêter et désactiver ${holder#unit:}" "fix_stop ${holder#unit:}" ;;
          docker:*) add_block "Le port $port est utilisé par le conteneur ${holder#docker:}." "arrêter ce conteneur et couper son redémarrage automatique" "fix_docker ${holder#docker:}" ;;
          *) add_block "Le port $port est utilisé par « $owner », hors systemd : arrêtez-le à la main." ;;
        esac
        ;;
    esac
  done
  # Interface publiée par nginx : il lui faut 80 et 443, libres ou déjà à lui.
  if [[ "$PROXY" == nginx ]]; then
    for port in 80 443; do
      owner="$(port_owner "$port")"
      [[ -z "$owner" || "$owner" == nginx ]] || add_block "Le port $port est utilisé par « $owner » : nginx ne pourra pas publier l'interface. Libérez-le ou utilisez --proxy none."
    done
    web_port=""
  fi
  owner=""
  if [[ -n "$web_port" ]]; then owner="$(port_owner "$web_port")"; fi
  case "$owner" in
    ''|node|MainThread) ;;
    *)
      if [[ -z "$WEB_PORT" && "$web_port" == 443 && "$owner" == nginx && "$PROXY" != none ]]; then
        add_block "Le port 443 est utilisé par nginx." "publier l'interface Meelu par un vhost nginx (${UI_DOMAIN:-$HOSTNAME_FQDN}), nginx et ses sites restent en place" "PROXY=nginx"
      elif [[ -z "$WEB_PORT" && "$web_port" == 443 ]]; then
        add_block "Le port 443 (interface Meelu) est utilisé par « $owner »." "placer l'interface Meelu sur le port 8443 et laisser « $owner » en place" "WEB_PORT=8443"
      else
        add_block "Le port $web_port (interface Meelu) est utilisé par « $owner ». Choisissez-en un autre avec --web-port."
      fi
      ;;
  esac
  if [[ "$MODE" == prod ]]; then
    owner="$(port_owner 80)"
    if [[ -n "$owner" && "$owner" != node && "$owner" != nginx ]] || [[ "$owner" == nginx && "$PROXY" == none ]]; then
      INFO+=("Le port 80 est utilisé par « $owner » : les certificats seront validés par DNS (Cloudflare) plutôt que par HTTP.")
    fi
    [[ -n "$WEB_PORT" && "$WEB_PORT" != 443 ]] && INFO+=("L'interface sera sur le port $WEB_PORT. La politique MTA-STS doit rester joignable en HTTPS sur 443 : servez https://mta-sts.<domaine>/.well-known/mta-sts.txt via votre serveur web existant (proxy vers Meelu).")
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
    allowed=" 22 $SSH_PORT 25 465 587 993 $web_port 8443 $([[ "$MODE" == prod ]] && echo '80 443') "
    local blocked=()
    for port in $(public_ports); do
      [[ "$allowed" == *" $port "* ]] || blocked+=("$port")
    done
    ((${#blocked[@]})) && add_adopt "Le pare-feu de Meelu refuse par défaut : ces ports aujourd'hui ouverts seront bloqués : ${blocked[*]}." \
      "laisser le pare-feu tel quel (Meelu ne le gère pas, ouvrez vous-même les ports mail)" "FIREWALL=none"
    nft_has_rules && INFO+=("Des règles nftables/iptables existent déjà : elles sont conservées, la table « meelu » s'y ajoute.")
  fi

  # Bon à savoir.
  sys_file /etc/meelu/meelu.json && INFO+=("Meelu est déjà installé : mise à jour, les données sont conservées.")
  if system_node; then
    if [[ "${NODE_MODE:-auto}" == bundled ]]; then
      INFO+=("Node.js $("$SYS_NODE" -v) est installé sur le système : il n'est pas modifié, Meelu utilise sa propre copie (--node bundled).")
    else
      INFO+=("Node.js $("$SYS_NODE" -v) du système sera utilisé par Meelu ($SYS_NODE), s'il charge ses modules ; sinon Meelu embarque Node.js ${NODE_VERSION:-22}.")
    fi
  elif [[ "$NODE_WHY" != absent ]]; then
    INFO+=("Node.js du système non utilisé : $NODE_WHY. Meelu embarque sa propre copie, le Node.js du système n'est pas modifié.")
  fi
  unit_active redis-server && INFO+=("Redis tourne déjà : Rspamd l'utilisera aussi.")
  [[ -n "$(ls -A "${MEELU_ROOT:-}/var/vmail" 2>/dev/null)" ]] && INFO+=("/var/vmail contient déjà des messages : ils ne sont pas importés.")
  (( $(mem_mb) > 0 && $(mem_mb) < 1500 )) && INFO+=("Mémoire faible ($(mem_mb) Mo) : ClamAV restera désactivé.")
  return 0
}

print_report() {
  local i
  if ((${#BLOCK[@]} + ${#ADOPT[@]} + ${#INFO[@]} == 0)); then
    log "Système propre : rien à signaler."
    return
  fi
  log "État du système"
  for i in "${!BLOCK[@]}"; do
    printf '  \033[31mBLOQUANT\033[0m %s\n' "${BLOCK[$i]}"
    [[ -n "${BLOCK_FIXD[$i]}" ]] && printf '           → proposé : %s\n' "${BLOCK_FIXD[$i]}"
  done
  for i in "${!ADOPT[@]}"; do
    printf '  \033[33mREPRIS  \033[0m %s\n' "${ADOPT[$i]}"
    [[ -n "${ADOPT_FIXD[$i]}" ]] && printf '           → proposé : %s\n' "${ADOPT_FIXD[$i]}"
  done
  for i in "${!INFO[@]}"; do printf '  INFO     %s\n' "${INFO[$i]}"; done
  echo
}

ask() { local a; read -r -p "$1 " a </dev/tty; [[ "$a" =~ ^[oOyY]$ ]]; }

# Décide quoi faire de chaque conflit : tout remplacer (--replace ou « t »), choisir un par un (« u »), ou annuler.
# Remplit RUN_FIXES avec les actions retenues ; s'arrête si un point bloquant reste sans solution (sauf --force).
resolve_conflicts() {
  local i choice mode=none unresolved=0
  ((${#BLOCK[@]} + ${#ADOPT[@]})) || return 0
  if [[ $REPLACE -eq 1 ]]; then
    mode=all
  elif [[ -t 0 && $ASSUME_YES -eq 0 ]]; then
    echo "Meelu peut remplacer l'existant : il applique les actions proposées et écrase les configurations"
    echo "(tout est sauvegardé avant dans /var/backups/meelu ; aucune boîte ni donnée n'est supprimée)."
    read -r -p "[t] tout remplacer   [u] choisir un par un   [a] annuler : " choice </dev/tty
    case "$choice" in t|T) mode=all ;; u|U) mode=one ;; *) exit 1 ;; esac
  else
    die "Des éléments existants doivent être remplacés (voir ci-dessus). Relancez avec --replace pour accepter les actions proposées, ou en interactif pour choisir."
  fi

  for i in "${!BLOCK[@]}"; do
    if [[ -n "${BLOCK_FIXC[$i]}" ]] && { [[ $mode == all ]] || ask "BLOQUANT : ${BLOCK[$i]} → ${BLOCK_FIXD[$i]} ? [o/N]"; }; then
      RUN_FIXES+=("${BLOCK_FIXC[$i]}")
    else
      unresolved=$((unresolved + 1))
      warn "Non résolu : ${BLOCK[$i]}"
    fi
  done
  for i in "${!ADOPT[@]}"; do
    if [[ -n "${ADOPT_FIXC[$i]}" ]]; then
      if [[ $mode == all ]] || ask "REPRIS : ${ADOPT[$i]} → ${ADOPT_FIXD[$i]} ? [o/N]"; then
        RUN_FIXES+=("${ADOPT_FIXC[$i]}")
      else
        warn "Laissé en place : ${ADOPT[$i]}"
      fi
    elif [[ $mode == one ]] && ! ask "REPRIS : ${ADOPT[$i]} → ${ADOPT_FIXD[$i]} ? [o/N]"; then
      die "Meelu ne peut pas s'installer sans ${ADOPT_FIXD[$i]%% ;*}."
    fi
  done
  if ((unresolved)); then
    [[ $FORCE -eq 1 ]] || die "$unresolved point(s) bloquant(s) non résolu(s). Corrigez-les, ou relancez avec --force si vous savez ce que vous faites."
    warn "--force : installation malgré les conflits. Les services concernés risquent de ne pas démarrer."
  fi
  # Les choix de configuration (port, pare-feu) s'appliquent tout de suite : ils changent la suite de l'installation.
  for i in "${!RUN_FIXES[@]}"; do
    case "${RUN_FIXES[$i]}" in WEB_PORT=8443) WEB_PORT=8443 ;; FIREWALL=none) FIREWALL=none ;; PROXY=nginx) PROXY=nginx ;; esac
  done
  return 0
}

# --- Actions de remplacement (après la sauvegarde, avant l'installation des paquets) -----------
fix_purge()   { log "Désinstallation : $*"; apt-get purge -y -qq "$@" >/dev/null; }
fix_stop()    { log "Arrêt et désactivation : $1"; systemctl disable -q --now "$1"; }
fix_docker()  { local c; for c in ${1//,/ }; do log "Arrêt du conteneur $c"; docker update -q --restart=no "$c" >/dev/null; docker stop "$c" >/dev/null; done; }
fix_mailcow() { log "Arrêt de mailcow (volumes conservés)"; (cd /opt/mailcow-dockerized && docker compose down); }
fix_miab() {
  local u
  for u in mailinabox spampd postgrey opendkim opendmarc; do systemctl disable -q --now "$u" 2>/dev/null || true; done
  mv /etc/mailinabox.conf /etc/mailinabox.conf.meelu-desactive
  log "Mail-in-a-Box désactivé (réversible : renommez /etc/mailinabox.conf.meelu-desactive et réactivez ses services)"
}
fix_iredmail() {
  local u
  for u in iredapd amavis sogo; do systemctl disable -q --now "$u" 2>/dev/null || true; done
  mv /etc/iredmail-release /etc/iredmail-release.meelu-desactive
  log "iRedMail désactivé (sa base MariaDB et ses boîtes sont conservées)"
}
run_fixes() {
  local f
  for f in "${RUN_FIXES[@]}"; do
    case "$f" in
      WEB_PORT=*|FIREWALL=*|PROXY=*) ;;
      fix_purge\ *|fix_stop\ *|fix_docker\ *|fix_mailcow|fix_miab|fix_iredmail)
        # shellcheck disable=SC2086 # mots internes, construits par detect_system
        $f || warn "Échec de : $f" ;;
      *) die "Action inconnue : $f" ;;
    esac
  done
}

# Sauvegarde de tout ce que Meelu peut modifier, avant la moindre écriture.
backup_existing() {
  local dest paths=() p
  for p in /etc/postfix /etc/dovecot /etc/rspamd /etc/nftables.conf /etc/nftables.d /etc/fail2ban/jail.d /etc/exim4 /etc/opendkim /etc/opendkim.conf /etc/opendmarc.conf /etc/mailman3; do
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
  --ui-domain DOMAINE     Domaine ou sous-domaine de l'interface, publié par un vhost nginx
  --helo-name NOM         Nom du DNS inverse (PTR) de l'IP, s'il diffère du nom d'hôte (détecté sinon)
  --proxy MODE            auto (défaut), nginx ou none
  --web-port PORT         Port de l'interface (défaut : 443 en prod, 8443 en local)
  --firewall MODE         auto (défaut), nftables ou none (vous gérez le pare-feu)
  --check                 Analyser le système et afficher le rapport, sans rien modifier
  --replace               Remplacer l'existant sans questions : appliquer toutes les actions proposées
                          (désinstaller/arrêter l'autre serveur mail, écraser les configurations)
  --adopt                 Ancien nom de --replace
  --force                 Continuer malgré des conflits bloquants non résolus (déconseillé)
  --version vX.Y.Z        Version publiée à installer (défaut : la dernière)
  --node MODE             auto (défaut : Node.js du système s'il convient, sinon copie embarquée),
                          system (exiger celui du système) ou bundled (toujours la copie embarquée)
  --from-source DIR       Installer depuis un dépôt Meelu local (développement)
  --no-lists              Ne pas installer Mailman 3 (pas de listes de diffusion)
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
    --version) RELEASE="$2"; shift 2 ;;
    --web-port) WEB_PORT="$2"; shift 2 ;;
    --ui-domain) UI_DOMAIN="$2"; shift 2 ;;
    --helo-name) HELO_NAME="$2"; shift 2 ;;
    --proxy) PROXY="$2"; shift 2 ;;
    --node) NODE_MODE="$2"; shift 2 ;;
    --firewall) FIREWALL="$2"; shift 2 ;;
    --no-lists) LISTS=0; shift ;;
    --check) CHECK_ONLY=1; shift ;;
    --replace|--adopt) REPLACE=1; shift ;;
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
[[ "$PROXY" =~ ^(auto|nginx|none)$ ]] || die "--proxy doit valoir auto, nginx ou none."
[[ "$NODE_MODE" =~ ^(auto|system|bundled)$ ]] || die "--node doit valoir auto, system ou bundled."
[[ -z "$HELO_NAME" || "$HELO_NAME" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || die "--helo-name : nom de domaine invalide."
[[ -z "$UI_DOMAIN" || "$UI_DOMAIN" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || die "--ui-domain : nom de domaine invalide."
# Un domaine d'interface demande nginx ; nginx déjà installé est réutilisé.
if [[ -n "$UI_DOMAIN" && "$PROXY" == auto ]]; then PROXY=nginx; fi
[[ "$FIREWALL" =~ ^(auto|nftables|none)$ ]] || die "--firewall doit valoir auto, nftables ou none."

. /etc/os-release
case "${ID}:${VERSION_ID}" in
  debian:12|debian:13|ubuntu:22.04|ubuntu:24.04) ;;
  *) die "Système non pris en charge : ${PRETTY_NAME}. Cibles : Debian 12, Debian 13, Ubuntu 22.04, Ubuntu 24.04." ;;
esac

# Ubuntu 22.04 ne fournit pas Mailman 3 : installation sans listes de diffusion.
if [[ "${ID}:${VERSION_ID}" == ubuntu:22.04 && $LISTS -eq 1 ]]; then
  warn "Ubuntu 22.04 ne fournit pas le paquet mailman3 : Meelu s'installe sans listes de diffusion (disponibles sur Debian 12/13 et Ubuntu 24.04)."
  LISTS=0
fi

ARCH="$(dpkg --print-architecture)"
case "$ARCH" in amd64) NODE_ARCH=x64 ;; arm64) NODE_ARCH=arm64 ;; *) die "Architecture non prise en charge : $ARCH" ;; esac

if [[ "$MODE" == prod ]]; then
  PUBLIC_IP="$(curl -fsS4 --max-time 5 https://api.ipify.org || true)"
  if [[ -n "$PUBLIC_IP" ]]; then
    # Le DNS inverse (PTR) n'a pas à être le nom d'hôte : il doit exister et pointer à son tour
    # vers l'IP. S'il porte un autre nom, Postfix l'annonce en envoi (HELO), comme l'attendent
    # les serveurs destinataires.
    if command -v dig >/dev/null; then PTR="$(dig +short -x "$PUBLIC_IP" 2>/dev/null | head -n1 || true)"
    else PTR="$(getent hosts "$PUBLIC_IP" | awk '{print $2}' || true)"; fi
    PTR="$(echo "${PTR%.}" | tr 'A-Z' 'a-z')"
    if [[ -z "$PTR" ]]; then
      warn "L'adresse $PUBLIC_IP n'a pas de DNS inverse : demandez-en un à votre hébergeur (par exemple $HOSTNAME_FQDN), sinon vos messages iront en spam."
    elif [[ "$PTR" != "$HOSTNAME_FQDN" ]]; then
      if getent ahostsv4 "$PTR" | awk '{print $1}' | grep -qxF "$PUBLIC_IP"; then
        [[ -n "$HELO_NAME" || ! "$PTR" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || HELO_NAME="$PTR"
        log "DNS inverse de $PUBLIC_IP : $PTR. Postfix s'annoncera sous $HELO_NAME en envoi ; le nom d'hôte reste $HOSTNAME_FQDN."
      else
        warn "Le DNS inverse de $PUBLIC_IP est $PTR, mais ce nom ne pointe pas vers $PUBLIC_IP : faites-le pointer vers le serveur ou demandez à l'hébergeur un DNS inverse qui y pointe, sinon vos messages iront en spam."
      fi
    fi
  fi
fi

detect_system
print_report
if [[ $CHECK_ONLY -eq 1 ]]; then
  ((${#BLOCK[@]})) && exit 2
  exit 0
fi
resolve_conflicts

log "Installation de Meelu en mode $MODE pour $HOSTNAME_FQDN (pare-feu : $FIREWALL)"
if [[ $ASSUME_YES -eq 0 && -t 0 ]]; then
  read -r -p "Continuer ? [o/N] " ok
  [[ "$ok" =~ ^[oOyY]$ ]] || exit 1
fi
backup_existing
run_fixes

# ------------------------------------------------------------------ paquets
log "Paquets système"
export DEBIAN_FRONTEND=noninteractive
echo "postfix postfix/main_mailer_type select No configuration" | debconf-set-selections
echo "postfix postfix/mailname string $HOSTNAME_FQDN" | debconf-set-selections
# Un dépôt tiers qui change seulement son libellé ou son origine (PPA marqué « deprecated »…)
# ferait échouer apt-get update : ces métadonnées sont acceptées, pas un changement de version
# ou de distribution, qui reste à valider par l'administrateur.
apt-get update -qq -o Acquire::AllowReleaseInfoChange::Label=true -o Acquire::AllowReleaseInfoChange::Origin=true \
  || die "apt-get update a échoué (voir ci-dessus) : corrigez ou désactivez le dépôt en cause dans /etc/apt/sources.list.d, puis relancez."
apt-get install -y -qq --no-install-recommends \
  postfix postfix-sqlite \
  dovecot-core dovecot-imapd dovecot-lmtpd dovecot-sqlite dovecot-sieve \
  rspamd redis-server fail2ban $([[ "$FIREWALL" == nftables ]] && echo nftables) \
  $([[ $LISTS -eq 1 ]] && echo mailman3) $([[ "$PROXY" == nginx ]] && echo nginx) \
  sqlite3 openssl ca-certificates curl xz-utils >/dev/null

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
install -d -m 0755 /etc/postfix/meelu /etc/nftables.d /etc/rspamd/local.d "${PREFIX:?}"

# ------------------------------------------------------------------ Node.js
# Celui du système s'il convient (voir system_node), sinon une copie officielle embarquée.
NODE_DIR="${PREFIX:?}/node"
install_bundled_node() {
  if [[ ! -x "$NODE_DIR/bin/node" || "$("$NODE_DIR/bin/node" -v)" != "v$NODE_VERSION" ]]; then
    log "Node.js $NODE_VERSION (embarqué, indépendant de la distribution)"
    local tmp base file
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
  NODE_BIN="$NODE_DIR/bin/node"
  NODE_SOURCE=bundled
}
NODE_BIN=""
NODE_SOURCE=""
if [[ "$NODE_MODE" != bundled ]] && system_node; then
  if ! runuser -u meelu -- "$SYS_NODE" -v >/dev/null 2>&1; then
    NODE_WHY="$SYS_NODE n'est pas exécutable par le compte meelu"
  elif [[ -n "$FROM_SOURCE" ]] && ! command -v npm >/dev/null; then
    NODE_WHY="npm est absent (nécessaire pour --from-source)"
  else
    NODE_BIN="$SYS_NODE"; NODE_SOURCE=system
    log "Node.js du système : $("$NODE_BIN" -v) ($NODE_BIN)"
  fi
fi
if [[ -z "$NODE_BIN" ]]; then
  [[ "$NODE_MODE" == system ]] && die "--node system : Node.js du système inutilisable (${NODE_WHY:-absent})."
  install_bundled_node
fi
export PATH="$(dirname "$NODE_BIN"):$PATH"

# ------------------------------------------------------------------ Meelu
if [[ -n "$FROM_SOURCE" ]]; then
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
  rm -rf "${PREFIX:?}/packaging" "${PREFIX:?}/installer"
  install -d "$PREFIX/packaging" "$PREFIX/installer"
  cp -r "$FROM_SOURCE/packaging/systemd" "$FROM_SOURCE/packaging/bin" "$PREFIX/packaging/"
  install -m 0755 "$FROM_SOURCE/installer/update.sh" "$PREFIX/installer/update.sh"
  echo "$(node -p "require('$FROM_SOURCE/package.json').version")-source" > "$PREFIX/VERSION"
  echo "$NODE_VERSION" > "$PREFIX/NODE_VERSION"
else
  # Archive publiée sur GitHub, vérifiée par sa somme SHA-256 (téléchargées en HTTPS).
  [[ "$RELEASE" == latest || "$RELEASE" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]] || die "--version : format vX.Y.Z attendu."
  base="$REPO_URL/releases/$([[ "$RELEASE" == latest ]] && echo latest/download || echo "download/$RELEASE")"
  file="meelu-linux-$ARCH.tar.gz"
  log "Téléchargement de Meelu ($RELEASE, $ARCH)"
  tmp="$(mktemp -d)"
  curl -fsSL "$base/$file" -o "$tmp/$file" || die "Téléchargement impossible : $base/$file"
  curl -fsSL "$base/$file.sha256" -o "$tmp/$file.sha256" || die "Somme de contrôle introuvable : $base/$file.sha256"
  (cd "$tmp" && sha256sum -c --quiet "$file.sha256") || die "Somme de contrôle de l'archive Meelu invalide."
  tar -xzf "$tmp/$file" -C "$tmp"
  for pkg in server agent web packaging installer; do
    rm -rf "${PREFIX:?}/${pkg:?}"
    cp -r "$tmp/meelu/$pkg" "$PREFIX/$pkg"
  done
  install -m 0644 "$tmp/meelu/VERSION" "$PREFIX/VERSION"
  [[ -f "$tmp/meelu/NODE_VERSION" ]] && install -m 0644 "$tmp/meelu/NODE_VERSION" "$PREFIX/NODE_VERSION"
  log "Meelu $(cat "$PREFIX/VERSION")"
  rm -rf "${tmp:?}"
fi

# Le Node.js du système doit charger les modules natifs compilés pour la version publiée.
if [[ "$NODE_SOURCE" == system ]] && ! node_compatible "$NODE_BIN" "$PREFIX/server"; then
  log "Adaptation des modules de Meelu à Node.js $("$NODE_BIN" -v)"
  adapt_modules "$NODE_BIN" "$PREFIX/server" || NODE_SOURCE=system-ko
fi
if [[ "$NODE_SOURCE" == system-ko ]]; then
  [[ "$NODE_MODE" == system ]] && die "--node system : Node.js $("$NODE_BIN" -v) ne charge pas les modules de Meelu (compilés pour Node.js ${NODE_VERSION%%.*})."
  warn "Node.js $("$NODE_BIN" -v) du système ne charge pas les modules de Meelu (compilés pour Node.js ${NODE_VERSION%%.*}) : copie embarquée utilisée."
  install_bundled_node
fi
# /opt/meelu/bin/node : le Node.js retenu, utilisé par les services et la commande meelu.
install -d -m 0755 "$PREFIX/bin"
ln -sfn "$NODE_BIN" "$PREFIX/bin/node"
echo "$NODE_SOURCE" > "$PREFIX/NODE_SOURCE"

# Commande « meelu » (administration, et « meelu update » pour les mises à jour).
install -m 0755 "$PREFIX/packaging/bin/meelu" /usr/local/bin/meelu

# ------------------------------------------------------------------ configuration Meelu
if [[ "$PROXY" == nginx ]]; then
  # nginx publie l'interface ; Meelu n'écoute qu'en local (8443, et 8080 pour Let's Encrypt).
  LISTEN_HOST="127.0.0.1"; LISTEN_PORT=8443
elif [[ "$MODE" == prod ]]; then LISTEN_HOST="0.0.0.0"; LISTEN_PORT="${WEB_PORT:-443}"; else LISTEN_HOST="127.0.0.1"; LISTEN_PORT="${WEB_PORT:-8443}"; fi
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
# Derrière nginx : réglages du proxy, y compris sur une installation existante.
if [[ "$PROXY" == nginx ]]; then
  "$NODE_BIN" -e '
    const f = "/etc/meelu/meelu.json", fs = require("fs"), c = JSON.parse(fs.readFileSync(f, "utf8"));
    Object.assign(c, { proxy: "nginx", listenHost: "127.0.0.1", listenPort: 8443 });
    if (process.argv[1] === "prod") c.acmeHttpPort = 8080;
    fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n");' "$MODE"
fi
# Port 80 : Meelu y répond aux validations Let's Encrypt (HTTP-01) et redirige vers HTTPS.
# S'il est déjà pris (Apache…), les certificats passent par Cloudflare (DNS-01).
if [[ "$MODE" == prod && "$PROXY" != nginx ]]; then
  owner80="$(port_owner 80)"
  if [[ -z "$owner80" || "$owner80" == node ]]; then
    "$NODE_BIN" -e '
      const f = "/etc/meelu/meelu.json", fs = require("fs"), c = JSON.parse(fs.readFileSync(f, "utf8"));
      if (!c.acmeHttpPort) { c.acmeHttpPort = 80; fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n"); }'
  fi
fi
if [[ ! -f /etc/meelu/secret.key ]]; then
  head -c 32 /dev/urandom | base64 > /etc/meelu/secret.key
  chown meelu:meelu /etc/meelu/secret.key
  chmod 0400 /etc/meelu/secret.key
fi

# ------------------------------------------------------------------ Mailman 3 (listes)
# Mailman n'écoute qu'en local : API REST sur 127.0.0.1:8001 (mot de passe aléatoire connu
# de Meelu seul), LMTP sur 127.0.0.1:8024. Postfix lui remet le courrier des listes d'après
# la base Meelu ; Mailman renvoie les messages par 127.0.0.1:25, où Rspamd les signe.
if [[ $LISTS -eq 1 ]]; then
  log "Mailman 3"
  MM_PASS="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
  python3 - "$HOSTNAME_FQDN" "$MM_PASS" <<'PY'
import configparser, sys
host, pw = sys.argv[1], sys.argv[2]
path = "/etc/mailman3/mailman.cfg"
c = configparser.ConfigParser(interpolation=None)
c.optionxform = str
c.read(path)
def put(section, **kv):
    if not c.has_section(section):
        c.add_section(section)
    for k, v in kv.items():
        c.set(section, k, v)
put("mailman", site_owner=f"postmaster@{host}")
put("webservice", hostname="127.0.0.1", port="8001", use_https="no", admin_user="meelu", admin_pass=pw)
put("mta", incoming="mailman.mta.null.NullMTA", outgoing="mailman.mta.deliver.deliver",
    lmtp_host="127.0.0.1", lmtp_port="8024", smtp_host="127.0.0.1", smtp_port="25")
put("archiver.prototype", enable="no")
with open(path, "w") as f:
    f.write("# Configuré par Meelu : API et raccordement à Postfix réécrits à chaque installation.\n")
    c.write(f)
PY
  chown root:list /etc/mailman3/mailman.cfg
  chmod 0640 /etc/mailman3/mailman.cfg
  MM_PASS="$MM_PASS" "$NODE_BIN" -e '
    const f = "/etc/meelu/meelu.json", fs = require("fs"), c = JSON.parse(fs.readFileSync(f, "utf8"));
    c.mailman = { url: "http://127.0.0.1:8001/3.1", user: "meelu", password: process.env.MM_PASS };
    fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n");'
  systemctl enable -q mailman3
  systemctl restart mailman3
fi

# ------------------------------------------------------------------ certificat initial
# Une CA interne signe le certificat du serveur. En mode local, sa racine est à importer
# sur les postes. En production, ce certificat est provisoire : Meelu demande un certificat
# Let's Encrypt une minute après son démarrage, puis le renouvelle 30 jours avant l'expiration
# (« meelu cert » pour l'état, « meelu cert renew » pour forcer).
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
    -extfile <(printf "subjectAltName=DNS:%s%s\nextendedKeyUsage=serverAuth" "$HOSTNAME_FQDN" "${UI_DOMAIN:+,DNS:$UI_DOMAIN}") -out "$CERT_DIR/cert.pem" 2>/dev/null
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
# Dovecot 2.4 (Debian 13) a un autre format de configuration.
DOVECOT_VERSION="$(dovecot --version 2>/dev/null | grep -oE '^[0-9]+\.[0-9]+' || echo 2.3)"
[[ "$DOVECOT_VERSION" == 2.4 ]] || DOVECOT_VERSION=2.3
runuser -u meelu -- sqlite3 "$DB" "INSERT INTO settings(key,value) VALUES('dovecot_version','$DOVECOT_VERSION') ON CONFLICT(key) DO UPDATE SET value=excluded.value;"
if [[ -n "$HELO_NAME" && "$HELO_NAME" != "$HOSTNAME_FQDN" ]]; then
  runuser -u meelu -- sqlite3 "$DB" "INSERT INTO settings(key,value) VALUES('helo_name','$HELO_NAME') ON CONFLICT(key) DO UPDATE SET value=excluded.value;"
fi
if [[ -n "$UI_DOMAIN" && "$UI_DOMAIN" != "$HOSTNAME_FQDN" ]]; then
  runuser -u meelu -- sqlite3 "$DB" "INSERT INTO settings(key,value) VALUES('ui_hostname','$UI_DOMAIN') ON CONFLICT(key) DO UPDATE SET value=excluded.value;"
fi
[[ "$PROXY" == nginx ]] && systemctl enable -q --now nginx

log "Configuration de Postfix, Dovecot, Rspamd et du pare-feu"
meelu apply
systemctl enable -q --now meelu
systemctl restart postfix dovecot rspamd

# ------------------------------------------------------------------ fin
echo
log "Meelu est installé."
if [[ "$(runuser -u meelu -- sqlite3 "$DB" 'SELECT COUNT(*) FROM admins')" == 0 ]]; then
  meelu setup-link
  if [[ "$MODE" == local && "$PROXY" != nginx ]]; then
    echo "Depuis votre poste : ssh -L 8443:127.0.0.1:8443 <serveur>, puis ouvrez le lien ci-dessus."
  fi
fi
if [[ "$MODE" == local ]]; then
  echo "Racine de la CA interne à importer sur vos postes : /etc/meelu/tls/meelu-root-ca.pem"
else
  echo "Certificat Let's Encrypt : demandé automatiquement dès que $HOSTNAME_FQDN pointe vers ce serveur (état : meelu cert)."
fi
