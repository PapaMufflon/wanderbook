#!/bin/bash
# Installs the Node.js version pinned in deploy/node-version into ~/wanderbook/runtime/node.
#
# Same approach as the scanner and the dashboard: photos are read from a network mount, which macOS
# guards with privacy grants. The official build is signed by the Node.js Foundation; kept at this
# fixed path, a grant survives version updates (Homebrew builds ask again each time).
set -euo pipefail

VERSION=$(tr -d '[:space:]' < "$(dirname "$0")/node-version")
TEAM_ID=HX7739G8FX # Node.js Foundation
RUNTIME="$HOME/wanderbook/runtime"
TARGET="$RUNTIME/node"

if [ "$("$TARGET/bin/node" -v 2>/dev/null)" = "v$VERSION" ]; then
  exit 0
fi

NAME="node-v$VERSION-darwin-$(uname -m | sed 's/x86_64/x64/')"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
curl -fsSL -o "$TMP/$NAME.tar.gz" "https://nodejs.org/dist/v$VERSION/$NAME.tar.gz"
curl -fsSL -o "$TMP/SHASUMS256.txt" "https://nodejs.org/dist/v$VERSION/SHASUMS256.txt"
(cd "$TMP" && grep " $NAME.tar.gz\$" SHASUMS256.txt | shasum -a 256 -c -)
tar -xzf "$TMP/$NAME.tar.gz" -C "$TMP"

codesign --verify --strict "$TMP/$NAME/bin/node"
SIGNATURE=$(codesign -dv "$TMP/$NAME/bin/node" 2>&1)
if ! grep -qx "TeamIdentifier=$TEAM_ID" <<< "$SIGNATURE"; then
  echo "node v$VERSION is not signed by the Node.js Foundation" >&2
  exit 1
fi

mkdir -p "$RUNTIME"
rm -rf "$TARGET.old"
[ -d "$TARGET" ] && mv "$TARGET" "$TARGET.old"
mv "$TMP/$NAME" "$TARGET"
rm -rf "$TARGET.old"
echo "installed node v$VERSION at $TARGET"
