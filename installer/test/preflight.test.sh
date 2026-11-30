#!/usr/bin/env bash
# Tests du diagnostic de l'installeur, avec un faux système (aucune commande réelle n'est lancée).
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
fails=0

run_case() {
  local name="$1" expect="$2"; shift 2
  local out
  out="$(
    set -e
    MEELU_SOURCE_ONLY=1 source "$HERE/../install.sh"
    MEELU_ROOT="$(mktemp -d)"
    MODE=prod SSH_PORT=22 FIREWALL=auto WEB_PORT="" PREFIX=/opt/meelu
    # Faux système par défaut : rien d'installé, rien qui écoute.
    pkg_installed() { [[ " ${PKGS:-} " == *" $1 "* ]]; }
    unit_active() { [[ " ${UNITS:-} " == *" $1 "* ]]; }
    port_owner() { local v="PORT_$1"; echo "${!v:-}"; }
    public_ports() { echo "${OPEN_PORTS:-}" | tr ' ' '\n'; }
    nft_has_rules() { false; }
    mem_mb() { echo 4096; }
    command() { if [[ "$1" == -v && "$2" == node ]]; then return 1; fi; builtin command "$@"; }
    eval "$*"
    detect_system
    printf 'BLOCK=%s\nADOPT=%s\nINFO=%s\nFIREWALL=%s\n' "${#BLOCK[@]}" "${#ADOPT[@]}" "${#INFO[@]}" "$FIREWALL"
    printf '%s\n' "${BLOCK[@]}" "${ADOPT[@]}" "${INFO[@]}"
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
run_case "port 25 pris par un autre programme" "port 25 est déjà utilisé par « docker-proxy »" 'PORT_25=docker-proxy'
run_case "port 25 tenu par postfix accepté" "^BLOCK=0$" 'PORT_25=master'
run_case "port 443 pris : proposer --web-port" "web-port" 'PORT_443=nginx'
run_case "--web-port contourne nginx" "^BLOCK=0$" 'PORT_443=nginx; WEB_PORT=8443'
run_case "ufw actif : pare-feu laissé tel quel" "^FIREWALL=none$" 'UNITS="ufw"'
run_case "opendkim arrêté" "opendkim tourne" 'UNITS="opendkim"'
run_case "ports ouverts qui seraient bloqués" "seront bloqués : 3000 5432" 'OPEN_PORTS="22 25 443 3000 5432"'
run_case "mailcow bloque" "mailcow" 'mkdir -p "$MEELU_ROOT/opt/mailcow-dockerized"'
run_case "postfix déjà configuré" "Postfix est déjà configuré" 'mkdir -p "$MEELU_ROOT/etc/postfix"; echo "virtual_alias_maps = hash:/etc/postfix/virtual" > "$MEELU_ROOT/etc/postfix/main.cf"'
run_case "postfix déjà géré par Meelu : rien" "^ADOPT=0$" 'mkdir -p "$MEELU_ROOT/etc/postfix"; printf "# Généré par Meelu.\nvirtual_alias_maps = x\n" > "$MEELU_ROOT/etc/postfix/main.cf"'

if ((fails)); then echo "$fails échec(s)"; exit 1; fi
echo "Tous les tests de diagnostic passent."
