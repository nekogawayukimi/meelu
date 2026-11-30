#!/usr/bin/env bash
# Construit l'archive publiée d'une version de Meelu pour l'architecture de la machine :
#   dist/meelu-linux-<amd64|arm64>.tar.gz
# Les modules natifs (better-sqlite3, argon2) sont compilés ici : construire sur la plus
# ancienne cible (Ubuntu 22.04, glibc 2.35) avec Node.js 22, comme le fait la CI de publication.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
case "$(uname -m)" in
  x86_64) ARCH=amd64 ;;
  aarch64) ARCH=arm64 ;;
  *) echo "Architecture non prise en charge : $(uname -m)" >&2; exit 1 ;;
esac
[[ "$(node -p 'process.versions.node.split(".")[0]')" == 22 ]] || { echo "Node.js 22 requis" >&2; exit 1; }
VERSION="${1:-$(node -p 'require("./package.json").version')}"

npm ci --no-audit --no-fund
npm run build

OUT="$ROOT/dist"
STAGE="$(mktemp -d)"
trap 'rm -rf "${STAGE:?}"' EXIT
PKG="$STAGE/meelu"
mkdir -p "$PKG"
for p in server agent; do
  mkdir -p "$PKG/$p"
  cp -r "packages/$p/dist" "packages/$p/package.json" "$PKG/$p/"
  # Dépendances de production seulement, verrouillées par le package-lock du dépôt.
  cp package-lock.json "$PKG/$p/" 2>/dev/null || true
  (cd "$PKG/$p" && npm install --omit=dev --no-audit --no-fund --no-package-lock >/dev/null && rm -f package-lock.json)
done
cp -r packages/web/dist "$PKG/web"
mkdir -p "$PKG/packaging" "$PKG/installer"
cp -r packaging/systemd packaging/bin "$PKG/packaging/"
cp installer/install.sh installer/update.sh "$PKG/installer/"
echo "$VERSION" > "$PKG/VERSION"
# Version de Node.js embarquée : « meelu update » l'installe si elle change.
node -p 'process.versions.node' > "$PKG/NODE_VERSION"

mkdir -p "$OUT"
tar -C "$STAGE" -czf "$OUT/meelu-linux-$ARCH.tar.gz" meelu
(cd "$OUT" && sha256sum "meelu-linux-$ARCH.tar.gz" > "meelu-linux-$ARCH.tar.gz.sha256")
echo "$OUT/meelu-linux-$ARCH.tar.gz ($VERSION)"
