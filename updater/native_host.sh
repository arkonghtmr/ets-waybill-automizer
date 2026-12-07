#!/bin/bash
DIR="$(cd "$(dirname "$0")" && pwd)"
for PY in /Library/Frameworks/Python.framework/Versions/Current/bin/python3 /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
  if [ -x "$PY" ]; then
    exec "$PY" "$DIR/native_host.py"
  fi
done
exec python3 "$DIR/native_host.py"
