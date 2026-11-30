#!/usr/bin/env bash
# Tests de « meelu update » sur une fausse installation : systemctl, runuser, curl, sqlite3,
# chown et dpkg sont remplacés par des doublures ; rien n'est installé sur la machine.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
UPDATE="$HERE/../update.sh"
fails=0
NODE_REAL="$(command -v node)"
NODE_VER="$(node -p 'process.versions.node')"

# Fausse installation de la version $1 dans un dossier neuf ; affiche le dossier.
setup() {
  local root; root="$(mktemp -d)"
  mkdir -p "$root/opt/node/bin" "$root/bin" "$root/etc" "$root/units" "$root/backups"
  ln -s "$NODE_REAL" "$root/opt/node/bin/node"
  for p in server agent web; do mkdir -p "$root/opt/$p"; echo "$1" > "$root/opt/$p/marker"; done
  mkdir -p "$root/opt/packaging/systemd" "$root/opt/packaging/bin" "$root/opt/installer"
  echo "unit $1" > "$root/opt/packaging/systemd/meelu.service"
  echo "unit $1" > "$root/opt/packaging/systemd/meelu-agent.service"
  echo "wrapper $1" > "$root/opt/packaging/bin/meelu"
  cp "$UPDATE" "$root/opt/installer/update.sh"
  echo "$1" > "$root/opt/VERSION"
  echo "$NODE_VER" > "$root/opt/NODE_VERSION"
  echo "base $1" > "$root/meelu.db"
  printf '{"dbPath":"%s","listenHost":"127.0.0.1","listenPort":8443,"proxy":"nginx"}\n' "$root/meelu.db" > "$root/etc/meelu.json"
  # Doublures. LOG reçoit chaque appel.
  cat > "$root/bin/systemctl" <<'EOF'
#!/bin/sh
echo "systemctl $*" >> "$STUB_LOG"
EOF
  cat > "$root/bin/runuser" <<'EOF'
#!/bin/sh
echo "runuser $*" >> "$STUB_LOG"
# « meelu apply » de la nouvelle version migre la base (simulé), puis peut échouer.
case "$*" in *cli.js\ apply*)
  v="$(cat "$MEELU_PREFIX/VERSION")"
  echo "migrée par $v" >> "$STUB_DB"
  [ "${FAIL_APPLY:-}" = "$v" ] && exit 1 ;;
esac
exit 0
EOF
  cat > "$root/bin/curl" <<'EOF'
#!/bin/sh
echo "curl $*" >> "$STUB_LOG"
case "$*" in
  *url_effective*) echo "https://github.com/nekogawayukimi/meelu/releases/tag/${LATEST:-v0.2.0}" ;;
  *healthz*) [ -z "${FAIL_HEALTH:-}" ] ;;
  *) exit 22 ;;
esac
EOF
  cat > "$root/bin/sqlite3" <<'EOF'
#!/bin/sh
# sqlite3 BASE ".backup 'DEST'"
dest="$(echo "$2" | sed "s/^.backup '\(.*\)'$/\1/")"
cp "$1" "$dest"
EOF
  printf '#!/bin/sh\nexit 0\n' > "$root/bin/chown"
  printf '#!/bin/sh\necho amd64\n' > "$root/bin/dpkg"
  chmod +x "$root/bin/"*
  echo "$root"
}

# Archive publiée de la version $2, construite dans $1 ; affiche son chemin.
archive() {
  local root="$1" v="$2" d; d="$(mktemp -d)"
  mkdir -p "$d/meelu/packaging/systemd" "$d/meelu/packaging/bin" "$d/meelu/installer"
  for p in server agent web; do mkdir -p "$d/meelu/$p"; echo "$v" > "$d/meelu/$p/marker"; done
  echo "unit $v" > "$d/meelu/packaging/systemd/meelu.service"
  echo "unit $v" > "$d/meelu/packaging/systemd/meelu-agent.service"
  echo "wrapper $v" > "$d/meelu/packaging/bin/meelu"
  cp "$UPDATE" "$d/meelu/installer/update.sh"
  echo "$v" > "$d/meelu/VERSION"
  echo "$NODE_VER" > "$d/meelu/NODE_VERSION"
  tar -C "$d" -czf "$root/meelu-linux-amd64.tar.gz" meelu
  (cd "$root" && sha256sum meelu-linux-amd64.tar.gz > meelu-linux-amd64.tar.gz.sha256)
  rm -rf "${d:?}"
  echo "$root/meelu-linux-amd64.tar.gz"
}

run() {
  local root="$1"; shift
  env PATH="$root/bin:$PATH" MEELU_PREFIX="$root/opt" MEELU_CONFIG="$root/etc/meelu.json" \
    MEELU_BACKUP_DIR="$root/backups" MEELU_BIN="$root/meelu-bin" MEELU_UNIT_DIR="$root/units" \
    MEELU_LOCK="$root/lock" MEELU_HEALTH_TRIES=1 MEELU_ARCH=amd64 \
    STUB_LOG="$root/log" STUB_DB="$root/meelu.db" bash "$root/opt/installer/update.sh" "$@" 2>&1
}

check() {
  local name="$1"; shift
  if "$@"; then echo "ok   $name"; else echo "FAIL $name"; fails=$((fails + 1)); fi
}

# 1. Mise à jour réussie depuis une archive.
r="$(setup 0.1.0)"; a="$(archive "$r" 0.2.0)"
out="$(run "$r" --archive "$a" -y)"; code=$?
check "mise à jour : succès" test "$code" = 0
check "mise à jour : nouvelle version en place" grep -qx 0.2.0 "$r/opt/VERSION"
check "mise à jour : code remplacé" grep -qx 0.2.0 "$r/opt/server/marker"
check "mise à jour : ancienne version gardée" grep -qx 0.1.0 "$r/opt/previous/VERSION"
check "mise à jour : base sauvegardée avant migration" grep -qx "base 0.1.0" "$(cat "$r/opt/previous/DB_BACKUP")"
check "mise à jour : commande meelu remplacée" grep -qx "wrapper 0.2.0" "$r/meelu-bin"
check "mise à jour : unités systemd remplacées" grep -qx "unit 0.2.0" "$r/units/meelu.service"
check "mise à jour : services redémarrés" grep -q "systemctl start meelu$" "$r/log"
check "mise à jour : configuration réappliquée" grep -q "cli.js apply" "$r/log"
check "mise à jour : dossier temporaire supprimé" bash -c "! ls -d '$r'/opt/.update-* 2>/dev/null"
check "mise à jour : message final" grep -q "à jour : version 0.2.0" <<<"$out"

# 2. Retour arrière manuel après une mise à jour réussie.
out="$(run "$r" --rollback -y)"; code=$?
check "rollback : succès" test "$code" = 0
check "rollback : ancienne version en place" grep -qx 0.1.0 "$r/opt/VERSION"
check "rollback : ancien code" grep -qx 0.1.0 "$r/opt/agent/marker"
check "rollback : base d'avant la mise à jour" bash -c "head -n1 '$r/meelu.db' | grep -qx 'base 0.1.0' && ! grep -q 'par 0.2.0' '$r/meelu.db'"
check "rollback : commande meelu restaurée" grep -qx "wrapper 0.1.0" "$r/meelu-bin"
check "rollback : plus de version précédente" test ! -e "$r/opt/previous"
out="$(run "$r" --rollback -y)"; code=$?
check "rollback sans version précédente : refusé" test "$code" != 0

# 3. L'interface ne répond pas : retour automatique à l'ancienne version.
r="$(setup 0.1.0)"; a="$(archive "$r" 0.2.0)"
out="$(FAIL_HEALTH=1 run "$r" --archive "$a" -y)"; code=$?
check "échec au démarrage : code d'erreur" test "$code" != 0
check "échec au démarrage : ancienne version remise" grep -qx 0.1.0 "$r/opt/VERSION"
check "échec au démarrage : ancien code" grep -qx 0.1.0 "$r/opt/web/marker"
check "échec au démarrage : message" grep -q "Mise à jour annulée" <<<"$out"

# 4. meelu apply échoue après migration : code et base d'avant sont restaurés.
r="$(setup 0.1.0)"; a="$(archive "$r" 0.2.0)"
out="$(FAIL_APPLY=0.2.0 run "$r" --archive "$a" -y)"; code=$?
check "échec de apply : code d'erreur" test "$code" != 0
check "échec de apply : ancienne version" grep -qx 0.1.0 "$r/opt/VERSION"
check "échec de apply : migration annulée" bash -c "! grep -q 'par 0.2.0' '$r/meelu.db'"

# 5. Somme de contrôle invalide : rien ne change.
r="$(setup 0.1.0)"; a="$(archive "$r" 0.2.0)"
echo "0000000000000000000000000000000000000000000000000000000000000000  meelu-linux-amd64.tar.gz" > "$a.sha256"
out="$(run "$r" --archive "$a" -y)"; code=$?
check "somme invalide : refusée" test "$code" != 0
check "somme invalide : rien ne change" grep -qx 0.1.0 "$r/opt/VERSION"
check "somme invalide : services non arrêtés" bash -c "! grep -q stop '$r/log' 2>/dev/null"

# 6. Même version, version plus ancienne.
r="$(setup 0.2.0)"; a="$(archive "$r" 0.2.0)"
out="$(run "$r" --archive "$a" -y)"
check "même version : déjà à jour" grep -q "déjà à jour" <<<"$out"
a="$(archive "$r" 0.1.5)"
out="$(run "$r" --archive "$a" -y)"; code=$?
check "version plus ancienne : refusée sans --force" bash -c "[ $code != 0 ] && grep -qx 0.2.0 '$r/opt/VERSION'"

# 7. --check et dernière version déjà installée (sans téléchargement).
r="$(setup 0.1.0)"
out="$(LATEST=v0.3.1 run "$r" --check)"
check "check : mise à jour annoncée" grep -q "Une mise à jour est disponible" <<<"$out"
out="$(LATEST=v0.1.0 run "$r" --check)"
check "check : à jour" grep -q "Meelu est à jour" <<<"$out"
out="$(LATEST=v0.1.0 run "$r" -y)"
check "déjà la dernière : rien de téléchargé" bash -c "grep -q 'déjà à jour' <<<\"\$1\" && ! grep -q releases/download '$r/log'" _ "$out"
out="$(run "$r" --version 1.2)"; code=$?
check "--version mal formée : refusée" test "$code" != 0

echo
if [[ $fails -gt 0 ]]; then echo "$fails test(s) en échec"; exit 1; fi
echo "Tous les tests de mise à jour passent."
