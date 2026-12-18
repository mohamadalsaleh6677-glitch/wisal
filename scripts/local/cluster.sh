#!/usr/bin/env bash
# Local, free, disposable two-instance SOCIA cluster + round-robin proxy for wave1 testing.
# - Two real server processes on two ports, sharing one disposable local PostgreSQL database.
# - Shared state via PostgreSQL (SHARED_STATE_DRIVER=pg): shared rate limits + leader locks + presence.
# - Socket.IO across instances via @socket.io/postgres-adapter (SOCKET_ADAPTER=postgres), websocket-first.
# No Redis, no cloud, no real/staging credentials. Run from the repo root or anywhere.
#
#   DATABASE_URL=postgres://USER:PASS@127.0.0.1:5432/DISPOSABLE_DB scripts/local/cluster.sh start
#   scripts/local/cluster.sh status|stop
#
# Environment (defaults in parentheses):
#   RUN_DIR=/tmp/socia-wave1         logs, pid files, generated JWT key (never inside the repo)
#   PORT_A=3101 PORT_B=3102 PROXY_PORT=3100
#   DB_POOL_MAX=20 DB_POOL_MIN=2 DB_STATEMENT_TIMEOUT_MS=5000
#   SELFHEAL_INTERVAL_MS=15000 SELFHEAL_LEADER_TTL_MS=45000
#   SHARED_STATE_PREFIX=socia_wave1
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CMD="${1:-status}"
RUN_DIR="${RUN_DIR:-/tmp/socia-wave1}"
PORT_A="${PORT_A:-3101}"; PORT_B="${PORT_B:-3102}"; PROXY_PORT="${PROXY_PORT:-3100}"
DB_POOL_MAX="${DB_POOL_MAX:-20}"; DB_POOL_MIN="${DB_POOL_MIN:-2}"; DB_STATEMENT_TIMEOUT_MS="${DB_STATEMENT_TIMEOUT_MS:-5000}"
SELFHEAL_INTERVAL_MS="${SELFHEAL_INTERVAL_MS:-15000}"; SELFHEAL_LEADER_TTL_MS="${SELFHEAL_LEADER_TTL_MS:-45000}"
PREFIX="${SHARED_STATE_PREFIX:-socia_wave1}"
mkdir -p "$RUN_DIR/logs" "$RUN_DIR/uploads-a" "$RUN_DIR/uploads-b" "$RUN_DIR/backups"

ensure_key() {
  if [ -z "${JWT_SECRET:-}" ]; then
    if [ ! -f "$RUN_DIR/jwt.key" ]; then head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$RUN_DIR/jwt.key"; chmod 600 "$RUN_DIR/jwt.key"; fi
    JWT_SECRET="$(cat "$RUN_DIR/jwt.key")"
  fi
}

write_env_file() {
  umask 077
  cat > "$RUN_DIR/cluster.env" <<EOF
export DATABASE_URL='$DATABASE_URL'
export JWT_SECRET='$JWT_SECRET'
export PORT_A='$PORT_A'
export PORT_B='$PORT_B'
export PROXY_PORT='$PROXY_PORT'
export RUN_DIR='$RUN_DIR'
export SHARED_STATE_PREFIX='$PREFIX'
EOF
}

start_one() {
  local name="$1" port="$2" app="$3"
  local dir="$RUN_DIR/logs"
  ( cd "$ROOT" || exit 1
    NODE_ENV=development PORT="$port" DATABASE_URL="$DATABASE_URL" JWT_SECRET="$JWT_SECRET" \
    INSTANCE_ID="wave1-$name" DB_APP_NAME="$app" \
    DB_POOL_MAX="$DB_POOL_MAX" DB_POOL_MIN="$DB_POOL_MIN" DB_STATEMENT_TIMEOUT_MS="$DB_STATEMENT_TIMEOUT_MS" \
    SHARED_STATE_DRIVER=pg SHARED_STATE_PREFIX="$PREFIX" \
    SOCKET_ADAPTER=postgres SOCKET_TRANSPORTS=websocket \
    PRESENCE_TTL_MS="${PRESENCE_TTL_MS:-30000}" PRESENCE_HEARTBEAT_MS="${PRESENCE_HEARTBEAT_MS:-10000}" \
    SELFHEAL_INTERVAL_MS="$SELFHEAL_INTERVAL_MS" SELFHEAL_LEADER_TTL_MS="$SELFHEAL_LEADER_TTL_MS" \
    RETENTION_ENABLED="${RETENTION_ENABLED:-true}" TRUST_PROXY=1 APP_ORIGINS="http://127.0.0.1:$PROXY_PORT,http://127.0.0.1:$port" \
    STORAGE_DRIVER=db UPLOAD_DIR="$RUN_DIR/uploads-$name" BACKUP_DIR="$RUN_DIR/backups" \
    nohup node src/server.js > "$dir/$name.log" 2>&1 < /dev/null &
    echo $! > "$RUN_DIR/$name.pid" )
}

wait_health() {
  local port="$1" tries=60
  while [ "$tries" -gt 0 ]; do
    if curl -fsS "http://127.0.0.1:$port/health" >/dev/null 2>&1; then return 0; fi
    sleep 0.25; tries=$((tries-1))
  done
  echo "instance on port $port did not become healthy" >&2; return 1
}

case "$CMD" in
  start)
    : "${DATABASE_URL:?set DATABASE_URL to a disposable LOCAL test database}"
    ensure_key; write_env_file
    start_one a "$PORT_A" socia-a
    # Wait for A to finish schema bootstrap before B starts, otherwise both instances race
    # CREATE TABLE IF NOT EXISTS / ALTER TABLE on a fresh database (duplicate pg_type error).
    wait_health "$PORT_A"
    start_one b "$PORT_B" socia-b
    ( cd "$ROOT" || exit 1
      nohup node scripts/local/proxy.js --port "$PROXY_PORT" --backends "http://127.0.0.1:$PORT_A,http://127.0.0.1:$PORT_B" > "$RUN_DIR/logs/proxy.log" 2>&1 < /dev/null &
      echo $! > "$RUN_DIR/proxy.pid" )
    wait_health "$PORT_B"
    echo "cluster started: a=:$PORT_A pid=$(cat "$RUN_DIR/a.pid")  b=:$PORT_B pid=$(cat "$RUN_DIR/b.pid")  proxy=:$PROXY_PORT pid=$(cat "$RUN_DIR/proxy.pid")  run_dir=$RUN_DIR"
    ;;
  stop)
    for f in proxy a b; do
      if [ -f "$RUN_DIR/$f.pid" ]; then pid="$(cat "$RUN_DIR/$f.pid")"; kill "$pid" 2>/dev/null || true; fi
    done
    sleep 1.5
    for f in proxy a b; do
      if [ -f "$RUN_DIR/$f.pid" ]; then pid="$(cat "$RUN_DIR/$f.pid")"; kill -9 "$pid" 2>/dev/null || true; rm -f "$RUN_DIR/$f.pid"; fi
    done
    echo "cluster stopped"
    ;;
  status)
    for f in a b proxy; do
      if [ -f "$RUN_DIR/$f.pid" ] && kill -0 "$(cat "$RUN_DIR/$f.pid")" 2>/dev/null; then echo "$f: running pid=$(cat "$RUN_DIR/$f.pid")"; else echo "$f: stopped"; fi
    done
    ;;
  *) echo "usage: $0 start|stop|status" >&2; exit 2 ;;
esac
