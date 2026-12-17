#!/usr/bin/env bash
# Hardware-independent integration suite runner.
#
# Usage:
#   ops/integration/run.sh [sim|live|url]
#
#   sim (default)  build the frontend, build/run the simulator container with
#                  docker build + docker run, wait for /api/health, run the full
#                  Bun/Playwright suite, and remove the container in a trap.
#   live           run the safe suite against the live box:
#                  BASE_URL / LIVE_URL / ZHOST (default https://zynthian.local:8443).
#   url            run against an explicit BASE_URL.
#
# The host docker-compose wrapper is not used; docker build + docker run work
# under both Docker and the podman-emulated docker CLI.  A standard
# docker-compose.yml is shipped next to the simulator for normal environments.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

TARGET="${1:-sim}"
TEST_DIR="ops/integration/tests"
BUN_TIMEOUT="${INTEGRATION_TIMEOUT_MS:-60000}"

if [ ! -d node_modules/playwright-core ]; then
	echo "error: node_modules/playwright-core missing — run: npm install" >&2
	exit 1
fi

run_tests() {
	INTEGRATION_TARGET="$1" BASE_URL="$2" NODE_TLS_REJECT_UNAUTHORIZED=0 \
		bun test --timeout "$BUN_TIMEOUT" "$TEST_DIR"
}

case "$TARGET" in
	sim)
		SIM_PORT="${SIM_PORT:-8099}"
		IMAGE="${SIM_IMAGE:-zynthian-webui-sim:local}"
		CONTAINER="zynthian-webui-sim-$$"
		SIM_BASE="http://127.0.0.1:${SIM_PORT}"

		if ! command -v docker >/dev/null 2>&1; then
			echo "error: docker CLI is required for the simulator target" >&2
			exit 1
		fi
		if ! command -v bun >/dev/null 2>&1; then
			echo "error: bun is required to run the integration suite" >&2
			exit 1
		fi

		cleanup() {
			docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
		}
		trap cleanup EXIT INT TERM

		echo "==> building frontend"
		bash ops/build-web.sh

		echo "==> building simulator image ($IMAGE)"
		docker build -f ops/integration/simulator/Dockerfile -t "$IMAGE" .

		echo "==> starting simulator container ($CONTAINER on port $SIM_PORT)"
		if ! docker run -d --rm --name "$CONTAINER" \
			-p "${SIM_PORT}:8099" \
			-e SIM_PORT=8099 \
			-e SIM_PUBLIC=/app/public \
			"$IMAGE" >/dev/null; then
			echo "error: could not start simulator container (is port $SIM_PORT free?)" >&2
			exit 1
		fi

		# Bounded health wait (~30 s).
		READY=0
		for _ in $(seq 1 60); do
			if curl -fsS --max-time 2 "${SIM_BASE}/api/health" >/dev/null 2>&1; then
				READY=1
				break
			fi
			sleep 0.5
		done
		if [ "$READY" -ne 1 ]; then
			echo "error: simulator did not become healthy at ${SIM_BASE}/api/health" >&2
			docker logs "$CONTAINER" >&2 2>/dev/null || true
			exit 1
		fi
		echo "==> simulator healthy at ${SIM_BASE}"

		echo "==> running integration suite against simulator"
		INTEGRATION_TARGET=sim SIM_URL="$SIM_BASE" BASE_URL="$SIM_BASE" \
			NODE_TLS_REJECT_UNAUTHORIZED=0 \
			bun test --timeout "$BUN_TIMEOUT" "$TEST_DIR"
		;;
	live)
		LIVE_BASE="${BASE_URL:-${LIVE_URL:-https://${ZHOST:-zynthian.local}:8443}}"
		LIVE_BASE="${LIVE_BASE%/}"
		echo "==> running safe integration suite against live target ${LIVE_BASE}"
		run_tests live "$LIVE_BASE"
		;;
	url)
		if [ -z "${BASE_URL:-}" ]; then
			echo "error: BASE_URL is required for the url target" >&2
			exit 1
		fi
		URL_BASE="${BASE_URL%/}"
		echo "==> running integration suite against ${URL_BASE}"
		run_tests url "$URL_BASE"
		;;
	*)
		echo "usage: $0 [sim|live|url]" >&2
		exit 2
		;;
esac
