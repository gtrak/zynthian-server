#!/usr/bin/env bash
# Read-only tour of the zynthian-server REST API.
#
# usage: BASE=https://zynthian.local:8443 examples/api-tour.sh
# Uses curl -k by default for a box with a self-signed certificate. To verify TLS,
# remove -k or set CURL_OPTS="" after installing a trusted certificate.
set -euo pipefail

BASE="${BASE:-https://zynthian.local:8443}"
CURL_BIN="${CURL:-curl}"
CURL_OPTS="${CURL_OPTS:--ksS --max-time 10}"

# shellcheck disable=SC2086
get() {
	local path="$1" title="$2"
	printf '\n=== %s ===\n%s\n' "$title" "$path"
	if ! "$CURL_BIN" $CURL_OPTS -f "$BASE$path" | python3 -m json.tool | head -n 80; then
		echo "(request failed — check BASE, certificate, and that the box is reachable)" >&2
		exit 1
	fi
}

get /api/state "Box state: devices, MIDI ports, Zynthian chains"
get /api/lp/state "Launchpad surface state (hardware-first mirror)"
get /api/seq/state "Sequencer state (engine-backed, one lane per deck)"
get /api/snapshots "Snapshots and ZS3 list"
get /api/routes "Physical device routing rules"

printf '\nRead-only tour complete.\n'
printf 'Next: see docs/API.md for POST endpoints and examples/play-note.html for WebSocket MIDI.\n'
