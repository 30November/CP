#!/usr/bin/env sh
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

if [ -x "$ROOT_DIR/backend/.venv/bin/python" ]; then
    PYTHON="$ROOT_DIR/backend/.venv/bin/python"
elif command -v python >/dev/null 2>&1; then
    PYTHON=python
else
    PYTHON=python3
fi

cd "$ROOT_DIR/backend"
"$PYTHON" serve.py --host 0.0.0.0 &
backend_pid=$!
trap 'kill "$backend_pid" 2>/dev/null || true' EXIT INT TERM

cd "$ROOT_DIR/frontend"
npm run dev -- --host 0.0.0.0
