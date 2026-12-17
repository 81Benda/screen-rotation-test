#!/bin/bash
# Installs the repository's check tools (tools/: acorn for the player's ES5 check)
# in Claude Code cloud sessions. The site itself has no dependencies.
set -euo pipefail

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

cd "${CLAUDE_PROJECT_DIR:-.}"

# Run the install only if a listed file has changed since the install last succeeded
hashes=tools/node_modules/.session-start.sha256
if ! sha256sum --check --status "$hashes" 2>/dev/null; then
  # Delete the old hashes first, so a failed install runs again next time
  rm -f "$hashes"
  npm install --prefix tools --no-audit --no-fund --no-update-notifier
  sha256sum .claude/hooks/session-start.sh tools/package.json tools/package-lock.json > "$hashes" || rm -f "$hashes"
fi
