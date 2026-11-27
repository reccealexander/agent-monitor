#!/bin/sh
# Claude Code hook → Agent Monitor bridge (optional).
#
# Forwards the hook payload (stdin) to the local dashboard and prints the
# dashboard's JSON reply to stdout, which Claude Code reads as hook output.
# For PermissionRequest the dashboard holds the reply until you approve/deny
# in the UI (or a timeout passes, after which Claude Code shows its own prompt).
#
# If the dashboard is not running, curl fails fast, nothing is printed, and
# Claude Code behaves exactly as if the hook did not exist.
#
# Register in ~/.claude/settings.json (see README → "Claude Code hook bridge").
PORT="${AGENT_MONITOR_PORT:-4317}"
curl -s --connect-timeout 1 --max-time 600 \
  -X POST -H 'content-type: application/json' \
  --data-binary @- "http://127.0.0.1:${PORT}/api/hooks/claude-code" 2>/dev/null || true
exit 0
