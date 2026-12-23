#!/bin/sh
# Edit a stopped session's file. Runs offline-command.ts in a separate Pi with no session, model or other extensions,
# because an installed package can reach Pi's session code only from inside Pi.
here=$(cd "$(dirname "$0")" && pwd -P)
exec pi --print --no-session --offline --no-extensions --no-mcp --no-skills --no-context-files --no-prompt-templates --no-themes \
  --extension "$here/offline-command.ts" -- "$@" </dev/null
