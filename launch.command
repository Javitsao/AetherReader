#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

MODE="${1:-app}"

if [[ "$MODE" == "--browser" || "$MODE" == "--lan" ]]; then
  echo "Starting Aether Reader in browser mode..."
  TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(16))')"
  LAN_FLAG=""
  if [[ "$MODE" == "--lan" ]]; then
    LAN_FLAG="--lan"
  fi
  python3 "$ROOT_DIR/backend/server.py" --port 8787 --token "$TOKEN" $LAN_FLAG &
  PID=$!
  trap "kill $PID 2>/dev/null || true" EXIT
  sleep 1
  open "http://127.0.0.1:8787/?token=$TOKEN"
  echo "Aether Reader running at http://127.0.0.1:8787/?token=$TOKEN (Ctrl+C to stop)"
  wait "$PID"
else
  if [[ ! -x "$ROOT_DIR/Aether.app/Contents/MacOS/Aether" ]]; then
    echo "Building Aether.app..."
    bash "$ROOT_DIR/native/build_app.sh"
  fi
  open "$ROOT_DIR/Aether.app"
fi
