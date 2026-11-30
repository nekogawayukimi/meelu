#!/usr/bin/env bash
# Tests de « meelu update » sur une fausse installation : systemctl, runuser, curl, sqlite3,
# chown et dpkg sont remplacés par des doublures ; rien n'est installé sur la machine.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
UPDATE="$HERE/../update.sh"
fails=0
NODE_REAL="$(command -v node)"
NODE_VER="$(node -p 'process.versions.node')"

# Modules natifs simulés dans $1/node_modules ; « ko » imite un module compilé pour un autre Node.js.
fake_modules() {
  mkdir -p "$1/node_modules/better-sqlite3" "$1/node_modules/@node-rs/argon2"
  if [[ "${2:-ok}" == ko ]]; then
    echo 'throw new Error("NODE_MODULE_VERSION mismatch");' > "$1/node_modules/better-sqlite3/index.js"
  else
    echo 'module.exports = class { close() {} };' > "$1/node_modules/better-sqlite3/index.js"
  fi
  echo 'module.exports = {};' > "$1/node_modules/@node-rs/argon2/index.js"
}

# Fausse installation de la version $1 dans un dossier neuf ; affiche le dossier.
# $2 = system : Meelu tourne avec le Node.js du système (pas de copie embarquée).
setup() {
  local root; root="$(mktemp -d)"
  mkdir -p "$root/opt/bin" "$root/bin" "$root/etc" "$root/units" "$root/backups"
  if [[ "${2:-bundled}" == system ]]; then
    ln -s "$NODE_REAL" "$root/opt/bin/node"; echo system > "$root/opt/NODE_SOURCE"
  else
    mkdir -p "$root/opt/node/bin"; ln -s "$NODE_REAL" "$root/opt/node/bin/node"
    ln -s "$root/opt/node/bin/node" "$root/opt/bin/node"; echo bundled > "$root/opt/NODE_SOURCE"
  fi
  # Copie « officielle » de Node.js servie par la fausse nodejs.org.
  mkdir -p "$root/nodejs/node-v$NODE_VER-linux-x64/bin"
  ln -s "$NODE_REAL" "$root/nodejs/node-v$NODE_VER-linux-x64/bin/node"
  tar -C "$root/nodejs" -cJf "$root/nodejs/node-v$NODE_VER-linux-x64.tar.xz" "node-v$NODE_VER-linux-x64"
  (cd "$root/nodejs" && sha256sum "node-v$NODE_VER-linux-x64.tar.xz" > SHASUMS256.txt)
  for p in server agent web; do mkdir -p "$root/opt/$p"; echo "$1" > "$root/opt/$p/marker"; done
  fake_modules "$root/opt/server"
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
out=""; prev=""
for a in "$@"; do [ "$prev" = -o ] && out="$a"; prev="$a"; done
case "$*" in
  *nodejs.org*SHASUMS256*) cp "$NODEJS_DIR/SHASUMS256.txt" "$out" ;;
  *nodejs.org*.tar.xz*) cp "$NODEJS_DIR"/*.tar.xz "$out" ;;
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
# $3 = ko : ses modules natifs ne se chargent pas avec le Node.js du système.
archive() {
  local root="$1" v="$2" d; d="$(mktemp -d)"
  mkdir -p "$d/meelu/server"; fake_modules "$d/meelu/server" "${3:-ok}"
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
    STUB_LOG="$root/log" STUB_DB="$root/meelu.db" NODEJS_DIR="$root/nodejs" bash "$root/opt/installer/update.sh" "$@" 2>&1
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

# 8. Node.js du système compatible : il reste utilisé, rien n'est téléchargé.
r="$(setup 0.1.0 system)"; a="$(archive "$r" 0.2.0)"
out="$(run "$r" --archive "$a" -y)"; code=$?
check "node système : succès" test "$code" = 0
check "node système : toujours utilisé" bash -c "grep -qx system '$r/opt/NODE_SOURCE' && [ \"\$(readlink '$r/opt/bin/node')\" = '$NODE_REAL' ]"
check "node système : pas de copie embarquée" test ! -e "$r/opt/node"
check "node système : rien de téléchargé sur nodejs.org" bash -c "! grep -q nodejs.org '$r/log'"

# 9. Node.js du système incompatible avec la nouvelle version (l'adaptation des modules échoue) :
#    copie embarquée téléchargée et vérifiée ; le retour arrière revient au Node.js du système.
r="$(setup 0.1.0 system)"; a="$(archive "$r" 0.2.0 ko)"
out="$(run "$r" --archive "$a" -y)"; code=$?
check "node système incompatible : succès" test "$code" = 0
check "node système incompatible : copie embarquée" bash -c "grep -qx bundled '$r/opt/NODE_SOURCE' && [ \"\$(readlink '$r/opt/bin/node')\" = '$r/opt/node/bin/node' ] && [ -e '$r/opt/node/bin/node' ]"
check "node système incompatible : avertissement" grep -q "copie embarquée utilisée" <<<"$out"
out="$(run "$r" --rollback -y)"; code=$?
check "node système incompatible : rollback vers le Node.js du système" bash -c "[ $code = 0 ] && grep -qx system '$r/opt/NODE_SOURCE' && [ \"\$(readlink '$r/opt/bin/node')\" = '$NODE_REAL' ]"

# 10. Installation d'avant le lien bin/node : le lien est créé vers la copie embarquée.
r="$(setup 0.1.0)"; rm -f "$r/opt/bin/node" "$r/opt/NODE_SOURCE"; a="$(archive "$r" 0.2.0)"
out="$(run "$r" --archive "$a" -y)"; code=$?
check "ancienne installation : lien créé" bash -c "[ $code = 0 ] && [ \"\$(readlink '$r/opt/bin/node')\" = '$r/opt/node/bin/node' ] && grep -qx bundled '$r/opt/NODE_SOURCE'"

echo
if [[ $fails -gt 0 ]]; then echo "$fails test(s) en échec"; exit 1; fi
echo "Tous les tests de mise à jour passent."
