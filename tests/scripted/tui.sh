#!/bin/sh
# TUI tests (needs python3; installs pyte once into a cache virtualenv).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
venv=${XDG_CACHE_HOME:-$HOME/.cache}/pi-renew-tests/venv
if [ ! -x "$venv/bin/python" ] || ! "$venv/bin/python" -c 'import pyte' 2>/dev/null; then
  python3 -m venv "$venv" && "$venv/bin/pip" install --quiet --disable-pip-version-check pyte
fi
exec "$venv/bin/python" -u -W ignore::DeprecationWarning "$here/tui.py" "$@"
