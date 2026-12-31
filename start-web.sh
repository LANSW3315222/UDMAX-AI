#!/usr/bin/env bash
# Start UDMAX in headless Web HTTP mode.
# Environment variables: HOST (default 127.0.0.1), PORT (default 5173), UDMAX_DATA_DIR.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${SCRIPT_DIR}"

export HOST="${HOST:-127.0.0.1}"
export PORT="${PORT:-5173}"
if [ -z "${UDMAX_DATA_DIR:-}" ]; then
  XDG_ROOT="${XDG_DATA_HOME:-${HOME}/.local/share}"
  export UDMAX_DATA_DIR="${XDG_ROOT}/udmax"
fi
mkdir -p "${UDMAX_DATA_DIR}"

echo "Starting UDMAX Web UI at http://${HOST}:${PORT} (data dir: ${UDMAX_DATA_DIR})"
exec node src/backend/httpServer.js
