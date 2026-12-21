#!/bin/bash
# Stores the Claude token for hut research and the research chat, then tests it. Run on the Mac:
#   ssh -t mac 'bash ~/wanderbook/app/deploy/set-claude-token.sh'
# Get a token with `claude setup-token`.
set -euo pipefail

CONFIG="$HOME/wanderbook/config.env"
export PATH="$HOME/.local/bin:$PATH"

read -rsp "Claude token (not shown): " TOKEN
echo
[[ "$TOKEN" =~ ^sk-ant-oat[A-Za-z0-9_-]+$ ]] || { echo "that is not a token from claude setup-token" >&2; exit 1; }

echo "testing it ..."
if ! (cd "$(mktemp -d)" && CLAUDE_CODE_OAUTH_TOKEN="$TOKEN" claude -p --setting-sources '' --strict-mcp-config --tools '' <<< 'Reply with OK.'); then
  echo "Claude did not accept the token; nothing was changed" >&2
  exit 1
fi

umask 077
{ grep -v '^CLAUDE_CODE_OAUTH_TOKEN=' "$CONFIG" || true; printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$TOKEN"; } > "$CONFIG.new"
mv "$CONFIG.new" "$CONFIG"
launchctl kickstart -k "gui/$(id -u)/ch.codeschmiede.wanderbook"
echo "saved, Wanderbook restarted"
