#!/usr/bin/env bash
# meelu update : met à jour Meelu vers la dernière version publiée sur GitHub.
#
#   sudo meelu update             met à jour vers la dernière version (après confirmation)
#   sudo meelu update --check     indique seulement si une version plus récente existe
#   sudo meelu update --rollback  revient à la version précédente
#
# Déroulé : téléchargement de l'archive et vérification SHA-256, puis la suite est confiée au
# script de la NOUVELLE version (qui connaît ses propres besoins : version de Node.js, fichiers).
# Celui-ci sauvegarde la base, remplace le code (l'ancien est gardé dans previous/), redémarre
# les services, vérifie que l'interface répond et réinstalle la configuration (meelu apply).
# Au moindre échec, l'ancienne version et la base d'avant la mise à jour sont remises en place.
# Les données (base, courrier, clés, configuration /etc/meelu) ne sont pas touchées autrement.
set -euo pipefail

# Chemins modifiables pour les tests uniquement.
PREFIX="${MEELU_PREFIX:-/opt/meelu}"
CONFIG="${MEELU_CONFIG:-/etc/meelu/meelu.json}"
BACKUP_DIR="${MEELU_BACKUP_DIR:-/var/backups/meelu}"
BIN_PATH="${MEELU_BIN:-/usr/local/bin/meelu}"
UNIT_DIR="${MEELU_UNIT_DIR:-/etc/systemd/system}"
LOCK_FILE="${MEELU_LOCK:-/run/meelu-update.lock}"
HEALTH_TRIES="${MEELU_HEALTH_TRIES:-30}"
REPO_URL="https://github.com/nekogawayukimi/meelu"

# Parties du code remplacées par une mise à jour (node/ seulement si sa version change).
PARTS=(server agent web packaging installer VERSION NODE_VERSION)

RELEASE=latest
CHECK=0
YES=0
FORCE=0
ROLLBACK=0
ARCHIVE=""
STAGED=""

log()  { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[!]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m[x]\033[0m %s\n' "$*" >&2; exit 1; }
ask()  { [[ $YES -eq 1 ]] && return 0; local a; read -r -p "$1 [o/N] " a </dev/tty || return 1; [[ "$a" =~ ^[oOyY]$ ]]; }

usage() {
  cat <<USAGE
Usage : meelu update [options]
  --check            Indiquer la version installée et la dernière publiée, sans rien modifier
  --version vX.Y.Z   Installer cette version publiée plutôt que la dernière
  --archive FICHIER  Installer une archive meelu-linux-<arch>.tar.gz déjà téléchargée
                     (vérifiée par FICHIER.sha256 s'il existe)
  --rollback         Revenir à la version précédente (et à la base d'avant la mise à jour)
  --force            Réinstaller la même version, ou installer une version plus ancienne
  -y, --yes          Ne pas demander de confirmation
USAGE
}

norm() { local v="${1#v}"; echo "${v%%[[:space:]]*}"; }
current_version() { if [[ -f "$PREFIX/VERSION" ]]; then norm "$(cat "$PREFIX/VERSION")"; else echo inconnue; fi; }
# Vrai si $1 est strictement plus récente que $2.
newer() { [[ "$1" != "$2" && "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n1)" == "$1" ]]; }

arch() {
  local a="${MEELU_ARCH:-$(dpkg --print-architecture)}"
  case "$a" in amd64|arm64) echo "$a" ;; *) die "Architecture non prise en charge : $a" ;; esac
}

# Dernière version publiée : GitHub redirige releases/latest vers releases/tag/vX.Y.Z.
latest_tag() {
  local url
  url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$REPO_URL/releases/latest")" \
    || die "Impossible de joindre $REPO_URL (réseau ?)."
  [[ "$url" =~ /releases/tag/(v[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?)$ ]] \
    || die "Aucune version publiée trouvée sur $REPO_URL/releases."
  echo "${BASH_REMATCH[1]}"
}

# Node.js retenu à l'installation (celui du système ou la copie embarquée), lien /opt/meelu/bin/node.
node_bin() { if [[ -e "$PREFIX/bin/node" ]]; then echo "$PREFIX/bin/node"; else echo "$PREFIX/node/bin/node"; fi; }
cfg_get() { "$(node_bin)" -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const v = c[process.argv[2]]; console.log(v === undefined ? "" : v);' "$CONFIG" "$1"; }

cli() { runuser -u meelu -- env MEELU_CONFIG="$CONFIG" NODE_ENV=production "$(node_bin)" "$PREFIX/server/dist/cli.js" "$@"; }

# Node.js officiel, vérifié par les sommes publiées par nodejs.org.
fetch_node() {
  local version="$1" dest="$2" na tmp file base
  case "$(arch)" in amd64) na=x64 ;; arm64) na=arm64 ;; esac
  base="https://nodejs.org/dist/v$version"
  file="node-v$version-linux-$na.tar.xz"
  log "Node.js $version"
  tmp="$(mktemp -d)"
  curl -fsSL "$base/$file" -o "$tmp/$file" || die "Téléchargement de Node.js impossible."
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt" || die "Sommes de contrôle Node.js introuvables."
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c --quiet) || die "Somme de contrôle Node.js invalide."
  install -d "$dest"
  tar -xJf "$tmp/$file" -C "$dest" --strip-components=1
  rm -rf "${tmp:?}"
}

# Les modules natifs (SQLite, argon2) du dossier $2 se chargent-ils avec le Node.js $1 ?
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

# L'interface répond-elle ? (derrière nginx : HTTP local ; sinon HTTPS, certificat non vérifié.)
healthy() {
  local host port scheme=https i
  host="$(cfg_get listenHost)"; port="$(cfg_get listenPort)"
  [[ -z "$host" || "$host" == 0.0.0.0 || "$host" == :: ]] && host=127.0.0.1
  [[ "$(cfg_get proxy)" == nginx ]] && scheme=http
  for ((i = 0; i < HEALTH_TRIES; i++)); do
    if systemctl is-active -q meelu && curl -fsk --max-time 3 -o /dev/null "$scheme://$host:$port/healthz"; then
      return 0
    fi
    sleep 1
  done
  return 1
}

install_entrypoints() {
  [[ -f "$PREFIX/packaging/bin/meelu" ]] && install -m 0755 "$PREFIX/packaging/bin/meelu" "$BIN_PATH"
  local u
  for u in meelu.service meelu-agent.service; do
    [[ -f "$PREFIX/packaging/systemd/$u" ]] && install -m 0644 "$PREFIX/packaging/systemd/$u" "$UNIT_DIR/$u"
  done
  systemctl daemon-reload
}

start_services() {
  systemctl start meelu-agent
  systemctl start meelu
}

# Copie atomique d'une base (même propriétaire et mêmes droits que la base en place).
put_db() {
  local src="$1" db="$2"
  cp "$src" "$db.meelu-tmp"
  if [[ -f "$db" ]]; then chown --reference="$db" "$db.meelu-tmp"; chmod --reference="$db" "$db.meelu-tmp"; fi
  mv -f "$db.meelu-tmp" "$db"
}

# Remet en place previous/ (code, Node.js, base). Utilisé après un échec et par --rollback.
restore_previous() {
  local prev="$PREFIX/previous" p db
  [[ -f "$prev/VERSION" ]] || die "Aucune version précédente à restaurer ($prev)."
  systemctl stop meelu meelu-agent || true
  for p in "${PARTS[@]}"; do
    rm -rf "${PREFIX:?}/${p:?}"
    if [[ -e "$prev/$p" ]]; then mv "$prev/$p" "$PREFIX/$p"; fi
  done
  if [[ -d "$prev/node" ]]; then rm -rf "${PREFIX:?}/node"; mv "$prev/node" "$PREFIX/node"; fi
  if [[ -f "$prev/NODE_LINK" ]]; then
    install -d -m 0755 "$PREFIX/bin"; ln -sfn "$(cat "$prev/NODE_LINK")" "$PREFIX/bin/node"
  else
    rm -f "$PREFIX/bin/node"
  fi
  if [[ -f "$prev/NODE_SOURCE" ]]; then mv -f "$prev/NODE_SOURCE" "$PREFIX/NODE_SOURCE"; else rm -f "$PREFIX/NODE_SOURCE"; fi
  db="$(cfg_get dbPath)"
  if [[ -f "$prev/DB_BACKUP" ]]; then
    local bak; bak="$(cat "$prev/DB_BACKUP")"
    if [[ -f "$bak" ]]; then put_db "$bak" "$db"; log "Base d'avant la mise à jour restaurée ($bak)."; fi
  fi
  rm -rf "${prev:?}"
  install_entrypoints
  start_services
  cli apply >/dev/null || warn "meelu apply a signalé une erreur : relancez-le pour voir le détail."
}

# Installe la version extraite dans $1 (appelé par le script de la nouvelle version).
apply_staged() {
  local stage="$1" cur new node_want node_have db stamp bak p
  cur="$(current_version)"
  new="$(norm "$(cat "$stage/VERSION")")"
  stamp="$(date +%Y%m%d-%H%M%S)"

  # Node.js : celui du système s'il charge les modules de la nouvelle version (au besoin adaptés),
  # sinon la copie embarquée, téléchargée si elle manque ou n'est pas à la version demandée.
  local src sys="" bundled=1
  src="$(cat "$PREFIX/NODE_SOURCE" 2>/dev/null || echo bundled)"
  if [[ "$src" == system ]]; then
    sys="$(readlink -f "$PREFIX/bin/node")"
    if node_compatible "$sys" "$stage/server"; then
      bundled=0
    elif log "Adaptation des modules à Node.js $("$sys" -v) du système" && adapt_modules "$sys" "$stage/server"; then
      bundled=0
    else
      warn "Node.js $("$sys" -v 2>/dev/null) du système ne charge pas les modules de Meelu $new : copie embarquée utilisée."
    fi
  fi
  if [[ $bundled -eq 1 ]]; then
    node_want="$(norm "$(cat "$stage/NODE_VERSION" 2>/dev/null || true)")"
    node_have="$(norm "$("$PREFIX/node/bin/node" -v 2>/dev/null || true)")"
    if [[ -n "$node_want" && "$node_want" != "$node_have" ]] || [[ -z "$node_have" ]]; then
      [[ -n "$node_want" ]] || die "Archive sans NODE_VERSION et aucune copie embarquée de Node.js."
      fetch_node "$node_want" "$stage/node"
    fi
  fi

  log "Arrêt de Meelu"
  systemctl stop meelu meelu-agent

  # Sauvegarde de la base : les migrations de la nouvelle version ne sont pas réversibles.
  db="$(cfg_get dbPath)"
  install -d -m 0700 "$BACKUP_DIR"
  bak="$BACKUP_DIR/avant-maj-$cur-vers-$new-$stamp.db"
  if [[ -f "$db" ]]; then
    sqlite3 "$db" ".backup '$bak'"
    chmod 0600 "$bak"
    log "Base sauvegardée : $bak"
  fi

  log "Remplacement du code ($cur → $new)"
  rm -rf "${PREFIX:?}/previous"
  install -d -m 0755 "$PREFIX/previous"
  for p in "${PARTS[@]}"; do
    if [[ -e "$PREFIX/$p" ]]; then mv "$PREFIX/$p" "$PREFIX/previous/$p"; fi
  done
  if [[ -d "$stage/node" ]]; then
    if [[ -d "$PREFIX/node" ]]; then mv "$PREFIX/node" "$PREFIX/previous/node"; fi
    mv "$stage/node" "$PREFIX/node"
  fi
  if [[ -L "$PREFIX/bin/node" ]]; then readlink "$PREFIX/bin/node" > "$PREFIX/previous/NODE_LINK"; fi
  if [[ -f "$PREFIX/NODE_SOURCE" ]]; then cp "$PREFIX/NODE_SOURCE" "$PREFIX/previous/NODE_SOURCE"; fi
  install -d -m 0755 "$PREFIX/bin"
  if [[ $bundled -eq 1 ]]; then
    ln -sfn "$PREFIX/node/bin/node" "$PREFIX/bin/node"; echo bundled > "$PREFIX/NODE_SOURCE"
  else
    ln -sfn "$sys" "$PREFIX/bin/node"; echo system > "$PREFIX/NODE_SOURCE"
  fi
  [[ -f "$bak" ]] && echo "$bak" > "$PREFIX/previous/DB_BACKUP"
  for p in "${PARTS[@]}"; do
    if [[ -e "$stage/$p" ]]; then mv "$stage/$p" "$PREFIX/$p"; fi
  done

  install_entrypoints
  log "Démarrage de Meelu $new"
  local failed=""
  if ! start_services || ! healthy; then
    failed="l'interface ne répond pas après le redémarrage (journalctl -u meelu)"
  else
    log "Réinstallation de la configuration (meelu apply)"
    cli apply || failed="meelu apply a échoué"
  fi
  if [[ -n "$failed" ]]; then
    warn "Échec de la mise à jour : $failed."
    warn "Retour à la version $cur."
    restore_previous
    die "Mise à jour annulée, Meelu $cur est de nouveau en service."
  fi
  log "Meelu est à jour : version $new (précédente gardée pour « meelu update --rollback »)."
}

# ------------------------------------------------------------------ options
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) CHECK=1; shift ;;
    --version) RELEASE="${2:-}"; shift 2 ;;
    --archive) ARCHIVE="${2:-}"; shift 2 ;;
    --rollback) ROLLBACK=1; shift ;;
    --force) FORCE=1; shift ;;
    --apply-staged) STAGED="${2:-}"; shift 2 ;;
    -y|--yes) YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "Option inconnue : $1" ;;
  esac
done

[[ $EUID -eq 0 || -n "${MEELU_PREFIX:-}" ]] || die "Lancez « sudo meelu update »."
[[ "$RELEASE" == latest || "$RELEASE" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]] || die "--version : format vX.Y.Z attendu."

if [[ $CHECK -eq 1 ]]; then
  cur="$(current_version)"; tag="$(latest_tag)"
  echo "Version installée : $cur"
  echo "Dernière version  : $(norm "$tag")"
  if newer "$(norm "$tag")" "$cur" || [[ "$cur" == inconnue ]]; then
    echo "Une mise à jour est disponible : sudo meelu update"
  else
    echo "Meelu est à jour."
  fi
  exit 0
fi

# Une seule mise à jour à la fois.
exec 9>"$LOCK_FILE"
flock -n 9 || die "Une mise à jour est déjà en cours."

if [[ -n "$STAGED" ]]; then
  [[ -f "$STAGED/meelu/VERSION" ]] || die "--apply-staged : archive extraite introuvable."
  trap 'rm -rf "${STAGED:?}"' EXIT
  apply_staged "$STAGED/meelu"
  exit 0
fi

if [[ $ROLLBACK -eq 1 ]]; then
  [[ -f "$PREFIX/previous/VERSION" ]] || die "Aucune version précédente à restaurer."
  prev="$(norm "$(cat "$PREFIX/previous/VERSION")")"
  echo "Retour de Meelu $(current_version) à $prev."
  [[ -f "$PREFIX/previous/DB_BACKUP" ]] && echo "La base revient à son état d'avant la mise à jour : les changements faits depuis sont perdus."
  ask "Continuer ?" || die "Abandon."
  restore_previous
  log "Meelu $prev est de nouveau en service."
  exit 0
fi

cur="$(current_version)"
stage="$(mktemp -d "$PREFIX/.update-XXXXXX")"
trap 'rm -rf "${stage:?}"' EXIT

if [[ -n "$ARCHIVE" ]]; then
  [[ -f "$ARCHIVE" ]] || die "Archive introuvable : $ARCHIVE"
  if [[ -f "$ARCHIVE.sha256" ]]; then
    (cd "$(dirname "$ARCHIVE")" && sha256sum -c --quiet "$(basename "$ARCHIVE").sha256") || die "Somme de contrôle de l'archive invalide."
  else
    warn "Pas de fichier $ARCHIVE.sha256 : archive non vérifiée."
  fi
  cp "$ARCHIVE" "$stage/meelu.tar.gz"
else
  tag="$RELEASE"
  [[ "$tag" == latest ]] && tag="$(latest_tag)"
  if [[ $FORCE -eq 0 ]]; then
    [[ "$(norm "$tag")" == "$cur" ]] && { log "Meelu est déjà à jour (version $cur)."; exit 0; }
  fi
  file="meelu-linux-$(arch).tar.gz"
  base="$REPO_URL/releases/download/$tag"
  log "Téléchargement de Meelu $tag"
  curl -fsSL "$base/$file" -o "$stage/$file" || die "Téléchargement impossible : $base/$file"
  curl -fsSL "$base/$file.sha256" -o "$stage/$file.sha256" || die "Somme de contrôle introuvable : $base/$file.sha256"
  (cd "$stage" && sha256sum -c --quiet "$file.sha256") || die "Somme de contrôle de l'archive Meelu invalide."
  mv "$stage/$file" "$stage/meelu.tar.gz"
fi

tar -xzf "$stage/meelu.tar.gz" -C "$stage"
rm -f "$stage"/*.tar.gz "$stage"/*.sha256
[[ -f "$stage/meelu/VERSION" && -f "$stage/meelu/installer/update.sh" ]] || die "Archive Meelu incomplète."
new="$(norm "$(cat "$stage/meelu/VERSION")")"

if [[ $FORCE -eq 0 && "$cur" != inconnue ]]; then
  [[ "$new" == "$cur" ]] && { log "Meelu est déjà à jour (version $cur)."; exit 0; }
  newer "$new" "$cur" || die "La version $new est plus ancienne que $cur : ajoutez --force (ou utilisez --rollback)."
fi

echo "Mise à jour de Meelu : $cur → $new"
echo "Le service web s'interrompt quelques secondes ; le courrier continue d'être reçu et distribué."
ask "Continuer ?" || die "Abandon."

# La suite est faite par le script de la nouvelle version.
trap - EXIT
exec 9>&-
args=(--apply-staged "$stage")
[[ $YES -eq 1 ]] && args+=(-y)
exec bash "$stage/meelu/installer/update.sh" "${args[@]}"
