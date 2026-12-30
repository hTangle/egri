#!/bin/sh
# Called by pi-acp with its original RPC and session arguments.
set -eu
exec pi "$@" --offline --no-approve --no-extensions --no-skills --no-prompt-templates --extension "$EGRI_PI_EXTENSION"
