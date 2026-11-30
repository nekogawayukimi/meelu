#!/usr/bin/env bash
# Tests du diagnostic de l'installeur, avec un faux système (aucune commande réelle n'est lancée).
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
fails=0

run_case() {
  local name="$1" expect="$2"; shift 2
  local out
  out="$(
    set -e; exec 2>&1
    MEELU_SOURCE_ONLY=1 source "$HERE/../install.sh"
    MEELU_ROOT="$(mktemp -d)"
    MODE=prod SSH_PORT=22 FIREWALL=auto WEB_PORT="" PREFIX=/opt/meelu PROXY=auto UI_DOMAIN="" HOSTNAME_FQDN=mail.example.org
    # Faux système par défaut : rien d'installé, rien qui écoute.
    pkg_installed() { [[ " ${PKGS:-} " == *" $1 "* ]]; }
    unit_active() { [[ " ${UNITS:-} " == *" $1 "* ]]; }
    port_owner() { local v="PORT_$1"; echo "${!v:-}"; }
    port_holder() { local v="HOLDER_$1"; echo "${!v:-}"; }
    public_ports() { echo "${OPEN_PORTS:-}" | tr ' ' '\n'; }
    nft_has_rules() { false; }
    mem_mb() { echo 4096; }
    command() { if [[ "$1" == -v && "$2" == node ]]; then return 1; fi; builtin command "$@"; }
    eval "$*"
    detect_system
    printf 'BLOCK=%s\nADOPT=%s\nINFO=%s\nFIREWALL=%s\n' "${#BLOCK[@]}" "${#ADOPT[@]}" "${#INFO[@]}" "$FIREWALL"
    printf '%s\n' "${BLOCK[@]}" "${ADOPT[@]}" "${INFO[@]}"
    printf 'FIX: %s\n' "${BLOCK_FIXC[@]}" "${ADOPT_FIXC[@]}"
    if [[ "${RESOLVE:-0}" == 1 ]]; then
      resolve_conflicts </dev/null
      printf 'RUN: %s\n' "${RUN_FIXES[@]}"
      printf 'WEB_PORT=%s FIREWALL=%s\n' "$WEB_PORT" "$FIREWALL"
    fi
  )"
  if grep -qE -- "$expect" <<<"$out"; then
    echo "ok   $name"
  else
    echo "FAIL $name"; echo "$out" | sed 's/^/     /'; fails=$((fails + 1))
  fi
}

run_case "système propre" "^BLOCK=0$" ':'
run_case "système propre : pare-feu nftables" "^FIREWALL=nftables$" ':'
run_case "exim est repris" "Exim est installé" 'PKGS="exim4-daemon-light"'
run_case "sendmail bloque" "^BLOCK=1$" 'PKGS="sendmail-bin"'
run_case "port 25 pris par un autre programme" "Le port 25 est utilisé par « docker-proxy »" 'PORT_25=docker-proxy'
run_case "port 25 tenu par postfix accepté" "^BLOCK=0$" 'PORT_25=master'
run_case "port 443 pris par apache : proposer le port 8443" "FIX: WEB_PORT=8443" 'PORT_443=apache2'
run_case "port 443 pris par nginx : proposer un vhost" "FIX: PROXY=nginx" 'PORT_443=nginx'
run_case "--proxy none avec nginx : port 8443" "FIX: WEB_PORT=8443" 'PORT_443=nginx; PROXY=none'
run_case "--ui-domain avec nginx en place : rien de bloquant" "^BLOCK=0$" 'PORT_443=nginx; PORT_80=nginx; PROXY=nginx'
run_case "proxy nginx mais apache sur 80 : bloquant" "Le port 80 est utilisé par « apache2 »" 'PORT_80=apache2; PROXY=nginx'
run_case "--web-port contourne nginx" "^BLOCK=0$" 'PORT_443=nginx; WEB_PORT=8443'
run_case "ufw actif : pare-feu laissé tel quel" "^FIREWALL=none$" 'UNITS="ufw"'
run_case "opendkim arrêté" "opendkim tourne" 'UNITS="opendkim"'
run_case "ports ouverts qui seraient bloqués" "seront bloqués : 3000 5432" 'OPEN_PORTS="22 25 443 3000 5432"'
run_case "mailcow bloque" "mailcow" 'mkdir -p "$MEELU_ROOT/opt/mailcow-dockerized"'
run_case "postfix déjà configuré" "Postfix est déjà configuré" 'mkdir -p "$MEELU_ROOT/etc/postfix"; echo "virtual_alias_maps = hash:/etc/postfix/virtual" > "$MEELU_ROOT/etc/postfix/main.cf"'
run_case "postfix déjà géré par Meelu : rien" "^ADOPT=0$" 'mkdir -p "$MEELU_ROOT/etc/postfix"; printf "# Généré par Meelu.\nvirtual_alias_maps = x\n" > "$MEELU_ROOT/etc/postfix/main.cf"'

# Actions de remplacement proposées.
run_case "sendmail : désinstallation proposée" "FIX: fix_purge sendmail-bin" 'PKGS="sendmail-bin"'
run_case "exim : désinstallation proposée" "FIX: fix_purge exim4 exim4-base exim4-config exim4-daemon-light" 'PKGS="exim4-daemon-light"'
run_case "mailcow : arrêt proposé" "FIX: fix_mailcow" 'mkdir -p "$MEELU_ROOT/opt/mailcow-dockerized"'
run_case "port 25 tenu par un service systemd" "FIX: fix_stop haraka.service" 'PORT_25=node; HOLDER_25=unit:haraka.service'
run_case "port 25 tenu par un conteneur" "FIX: fix_docker mx-1,mx-2" 'PORT_25=docker-proxy; HOLDER_25=docker:mx-1,mx-2'
run_case "port 25 hors systemd : pas d'action" "arrêtez-le à la main" 'PORT_25=haraka'
run_case "pare-feu : laisser tel quel proposé" "FIX: FIREWALL=none" 'OPEN_PORTS="22 25 443 3000"'
run_case "Mailman 3 déjà configuré : repris" "Mailman 3 est déjà configuré" 'mkdir -p "$MEELU_ROOT/etc/mailman3"; echo "[mailman]" > "$MEELU_ROOT/etc/mailman3/mailman.cfg"'
run_case "Mailman 3 déjà configuré par Meelu : rien" "^ADOPT=0$" 'mkdir -p "$MEELU_ROOT/etc/mailman3"; echo "# Configuré par Meelu" > "$MEELU_ROOT/etc/mailman3/mailman.cfg"'
# Résolution non interactive.
run_case "--replace applique tout" "RUN: fix_purge sendmail-bin" 'PKGS="sendmail-bin"; REPLACE=1; RESOLVE=1'
run_case "--replace déplace l'interface" "WEB_PORT=8443 FIREWALL=nftables" 'PORT_443=apache2; REPLACE=1; RESOLVE=1'
run_case "--replace passe par nginx" "RUN: PROXY=nginx" 'PORT_443=nginx; REPLACE=1; RESOLVE=1'
run_case "sans --replace en non interactif : arrêt" "relancez avec --replace|Relancez avec --replace" 'PKGS="sendmail-bin"; RESOLVE=1'
run_case "bloquant sans action : arrêt même avec --replace" "non résolu" 'PORT_25=haraka; REPLACE=1; RESOLVE=1'

if ((fails)); then echo "$fails échec(s)"; exit 1; fi
echo "Tous les tests de diagnostic passent."
