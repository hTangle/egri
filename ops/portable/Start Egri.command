#!/bin/sh
set -eu
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"
export EGRI_OPEN_BROWSER="${EGRI_OPEN_BROWSER:-1}"
exec "$(dirname "$0")/egri" "$@"
