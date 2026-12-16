#!/usr/bin/env bash
# Program a short demo pattern on one deck channel via the sequencer REST API.
#
# usage: BASE=https://zynthian.local:8443 CHAN=0 examples/demo-pattern.sh --yes
# WARNING: clears and edits the pattern on CHAN and starts the transport.
# Pick a spare deck's MIDI channel (see /api/state chains[].midi_chan) or clear it
# afterwards with: curl -X POST .../api/seq/clear -d '{"chan":<CHAN>}'.
set -euo pipefail

if [ "${1:-}" != "--yes" ]; then
	echo "usage: $0 --yes   (edits the pattern on CHAN; set BASE and CHAN)" >&2
	echo "Pick an existing deck's MIDI channel; this clears that deck's pattern." >&2
	exit 2
fi

BASE="${BASE:-https://zynthian.local:8443}"
CHAN="${CHAN:-0}"
CURL_BIN="${CURL:-curl}"
CURL_OPTS="${CURL_OPTS:--ksS --max-time 15}"

# shellcheck disable=SC2086
post() {
	local path="$1" body="$2"
	"$CURL_BIN" $CURL_OPTS -f -X POST "$BASE$path" \
		-H 'Content-Type: application/json' -d "$body" >/dev/null
}

echo "Programming a 16-step pattern on channel ${CHAN} at ${BASE}…"
post /api/seq/tempo '{"bpm":120}'
post /api/seq/length "{\"chan\":${CHAN},\"steps\":16}"
post /api/seq/clear "{\"chan\":${CHAN}}"

# A minor arpeggio: C4 E4 G4 A4, one note per beat.
notes=(60 64 67 69)
for i in "${!notes[@]}"; do
	step=$((i * 4))
	post /api/seq/note "{\"chan\":${CHAN},\"step\":${step},\"note\":${notes[$i]},\"velocity\":100,\"duration\":1.0}"
done

post /api/seq/transport '{"action":"start"}'
echo "Started. Inspect with: curl .../api/seq/state"
echo "Stop with: curl -X POST $BASE/api/seq/transport -H 'Content-Type: application/json' -d '{\"action\":\"stop\"}'"
echo "Clear with: curl -X POST $BASE/api/seq/clear -H 'Content-Type: application/json' -d '{\"chan\":${CHAN}}'"
