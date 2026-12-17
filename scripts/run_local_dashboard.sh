#!/usr/bin/env bash
# Desktop development stack. No system installation or FC reconfiguration.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
PY="$ROOT/.venv/bin/python"
LOGS="$ROOT/.local-dashboard"
export ARK_MAVLINK_CONNECTION="${ARK_MAVLINK_CONNECTION:-udpin:0.0.0.0:14571}"
if [[ ! -x "$PY" || ! -d services/ark-ui-backend/node_modules || ! -d frontend/node_modules ]]; then
    echo 'Install dependencies first; see LOCAL-DASHBOARD.md.' >&2
    exit 1
fi
# Fail before spawning anything if a previous stack or another app owns a port.
"$PY" - <<'PY'
import os
import socket
connection = os.environ['ARK_MAVLINK_CONNECTION']
if connection.startswith(('udpin:', 'udp:')):
    _, host, port = connection.split(':')
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.bind((host, int(port)))
        except OSError as e:
            raise SystemExit(f'UDP {host}:{port} unavailable: {e}')
for port in (3000, 3001, 3002, 3003, 3004, 8080):
    with socket.socket() as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(('127.0.0.1', port))
        except OSError as e:
            raise SystemExit(f'TCP {port} unavailable: {e}. Stop the previous dashboard first.')
PY
mkdir -p "$LOGS"
children=()
cleanup() {
    trap - EXIT INT TERM
    for pid in "${children[@]}"; do kill -- "-$pid" 2>/dev/null || true; done
    wait || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
start() {
    local label="$1"; shift
    setsid "$@" >"$LOGS/$label.log" 2>&1 &
    children+=("$!")
}
peer_args=()
# An explicitly empty ARK_FC_IP disables the outbound probe.
fc_ip="${ARK_FC_IP-10.41.10.2}"
if [[ -n "$fc_ip" && "$ARK_MAVLINK_CONNECTION" == udpin:* ]]; then
    peer_args=(--udp-peer "$fc_ip" "${ARK_FC_PORT:-14602}")
fi
start autopilot "$PY" -u services/autopilot-manager/autopilot_manager.py \
    --connection-string "$ARK_MAVLINK_CONNECTION" "${peer_args[@]}" --host 127.0.0.1 --port 3003
start system "$PY" -u services/system-manager/system_manager.py
start network "$PY" -u services/connection-manager/connection_manager.py
start services "$PY" -u services/service-manager/service_manager.py
start gateway env HOST=127.0.0.1 PORT=3000 \
    AUTOPILOT_SERVICE_URL=http://127.0.0.1:3003 \
    SYSTEM_SERVICE_URL=http://127.0.0.1:3004 \
    NETWORK_SERVICE_URL=http://127.0.0.1:3001 \
    SERVICE_MANAGER_URL=http://127.0.0.1:3002 \
    node services/ark-ui-backend/index.js
start frontend npm --prefix frontend run serve -- --host 127.0.0.1 --port 8080
echo "Dashboard: http://127.0.0.1:8080/autopilot-page"
echo "MAVLink: $ARK_MAVLINK_CONNECTION"
echo "Logs: $LOGS/*.log. Ctrl+C stops this stack."
set +e
wait -n "${children[@]}"
result=$?
echo 'A dashboard process exited. Check .local-dashboard/*.log.' >&2
exit "$result"
