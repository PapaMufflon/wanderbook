#!/usr/bin/env bash
#
# Builds the frontend here and installs it with the backend on the Mac mini (~/wanderbook).
#
# Usage:  deploy/deploy.sh [--copy-db] [--host <ssh-alias>]
#
#   --copy-db   also replace the Mac's database with this PC's. Everything changed on the Mac
#               since the last copy is lost, except for the database it replaces, which is kept
#               as data/map.sqlite.replaced.
#
set -euo pipefail

HOST=mac
COPY_DB=0
while [ $# -gt 0 ]; do
  case "$1" in
    --copy-db) COPY_DB=1 ;;
    --host)    HOST="$2"; shift ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *)         echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10)
"${SSH[@]}" "$HOST" true || { echo "cannot reach '$HOST' over ssh" >&2; exit 1; }

echo "==> building the frontend"
npm --prefix "$ROOT/map" run build

STAGE=$(mktemp -d)
SNAPSHOT="$ROOT/map-backend/data/map.sqlite.deploy"
trap 'rm -rf "$STAGE"; rm -f "$SNAPSHOT"' EXIT
mkdir "$STAGE/app"
cp -R "$ROOT"/map-backend/{src,scripts,package.json,package-lock.json,tsconfig.json} "$STAGE/app/"
cp -R "$ROOT/map/dist/map/browser" "$STAGE/app/web"
cp -R "$ROOT/deploy" "$STAGE/app/deploy"

echo "==> shipping the app"
"${SSH[@]}" "$HOST" 'mkdir -p ~/wanderbook && rm -rf ~/wanderbook/app.new && mkdir ~/wanderbook/app.new'
tar -C "$STAGE/app" -czf - . | "${SSH[@]}" "$HOST" 'tar -C ~/wanderbook/app.new -xzf -'

if [ "$COPY_DB" = 1 ]; then
  echo "==> shipping the database"
  rm -f "$SNAPSHOT"
  # VACUUM INTO gives a consistent copy, including the write-ahead log, while the app runs.
  (cd "$ROOT/map-backend" && node -e "
    const { DatabaseSync } = require('node:sqlite');
    new DatabaseSync('data/map.sqlite', { readOnly: true }).exec(\"VACUUM INTO 'data/map.sqlite.deploy'\");")
  gzip -1 -c "$SNAPSHOT" | "${SSH[@]}" "$HOST" 'mkdir -p ~/wanderbook/data && gunzip -c > ~/wanderbook/data/map.sqlite.new'
fi

"${SSH[@]}" "$HOST" 'bash ~/wanderbook/app.new/deploy/remote-install.sh'
