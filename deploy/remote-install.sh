#!/bin/bash
# Runs on the Mac, started by deploy.sh: switches to the app in ~/wanderbook/app.new (and the
# database in data/map.sqlite.new, if there is one) and restarts the launchd jobs.
set -euo pipefail

ROOT="$HOME/wanderbook"
NEW="$ROOT/app.new"
AGENTS="$HOME/Library/LaunchAgents"
DOMAIN="gui/$(id -u)"
JOB=ch.codeschmiede.wanderbook
export PATH="$ROOT/runtime/node/bin:$PATH"

mkdir -p "$ROOT/data" "$ROOT/backups" "$ROOT/logs" "$AGENTS"
bash "$NEW/deploy/install-node.sh"
(cd "$NEW" && npm ci --no-audit --no-fund)
ln -s "$ROOT/data" "$NEW/data"

if [ ! -f "$ROOT/config.env" ]; then
  sed "s|__HOME__|$HOME|g" "$NEW/deploy/config.example.env" > "$ROOT/config.env"
  chmod 600 "$ROOT/config.env"
  echo "created $ROOT/config.env"
fi

if [ -f "$ROOT/data/map.sqlite.new" ]; then
  [ "$(sqlite3 "$ROOT/data/map.sqlite.new" 'PRAGMA quick_check')" = ok ] || { echo "the copied database is damaged" >&2; exit 1; }
fi

unload() {
  launchctl bootout "$DOMAIN/$1" 2>/dev/null || true
  # bootout returns before the job is gone; bootstrapping too early fails with "5: Input/output error".
  for _ in $(seq 40); do
    launchctl print "$DOMAIN/$1" >/dev/null 2>&1 || return 0
    sleep 0.5
  done
  echo "$1 did not stop" >&2
  return 1
}

unload "$JOB"
unload "$JOB-backup"
unload "$JOB-mount"

rm -rf "$ROOT/app.prev"
[ -d "$ROOT/app" ] && mv "$ROOT/app" "$ROOT/app.prev"
mv "$NEW" "$ROOT/app"

if [ -f "$ROOT/data/map.sqlite.new" ]; then
  cd "$ROOT/data"
  if [ -f map.sqlite ]; then
    sqlite3 map.sqlite 'PRAGMA wal_checkpoint(TRUNCATE)' >/dev/null
    mv map.sqlite map.sqlite.replaced
  fi
  rm -f map.sqlite-wal map.sqlite-shm
  mv map.sqlite.new map.sqlite
fi

for label in "$JOB-mount" "$JOB" "$JOB-backup"; do
  sed "s|__HOME__|$HOME|g" "$ROOT/app/deploy/$label.plist" > "$AGENTS/$label.plist"
  launchctl bootstrap "$DOMAIN" "$AGENTS/$label.plist"
done

PORT=$(sed -n 's/^PORT=//p' "$ROOT/config.env")
for _ in $(seq 30); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" 2>/dev/null; then
    echo
    echo "running at http://$(sed -n 's/^PUBLIC_HOST=//p' "$ROOT/config.env")/"
    exit 0
  fi
  sleep 1
done
echo "the app did not answer; see $ROOT/logs/wanderbook.log (previous version: app.prev)" >&2
tail -20 "$ROOT/logs/wanderbook.log" >&2
exit 1
