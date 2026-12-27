#!/bin/sh
# Runs every service as its own process in one container, for hosts that give you a single free port.
# docker-compose.yml runs the same code as separate containers.
set -u
rand() { node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))'; }
# Service-to-service secrets never need to be known outside this container.
export INTERNAL_TOKEN="${INTERNAL_TOKEN:-$(rand)}" SESSION_SECRET="${SESSION_SECRET:-$(rand)}" AGENT_API_KEY="${AGENT_API_KEY:-tmt_$(rand)}"
export GATEWAY_URL="http://127.0.0.1:${PORT:-8080}"
if [ -z "${REDIS_URL:-}" ]; then
  export REDIS_URL=redis://127.0.0.1:6379
  redis-server --save "" --appendonly no --maxmemory 48mb --maxmemory-policy volatile-lru --bind 127.0.0.1 --loglevel warning &
fi
# A crashed service restarts on its own; the others keep serving.
keep() { while :; do node --max-old-space-size="$1" "$2"; echo "$2 stopped (exit $?), restarting in 2s"; sleep 2; done; }
keep 128 services/gateway/server.ts &
keep 80 services/control-plane/server.ts &
keep 72 services/worker/main.ts &
keep 72 services/agent/server.ts &
[ "${MOCK_PROVIDERS:-}" = true ] && keep 72 services/mock-provider/server.ts &
trap 'kill 0' TERM INT
wait
