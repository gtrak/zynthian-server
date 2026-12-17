#!/usr/bin/env bash
# Bounded emergency/maintenance recovery for the zynthian box.
#
# What it does (all remote steps bounded; never reboots, never touches audio or
# network configuration):
#   1. quiesce in safe order: stop zynthian-webui -> zynthian -> bridge ->
#      vncserver0 (if it was active) -> jack2 with --no-block + wait + SIGKILL
#      stragglers; kill leftover zynthian_main.py / zynthian.sh / engines /
#      jackd / Xorg / startx / x11vnc without touching ssh or systemd;
#   2. clean stale /tmp/.X*-lock + /tmp/.X11-unix/X* whose owner is gone;
#   3. move a corrupt snapshots/last_state.zss to /root/backups/ (valid files and
#      decks/routes/setlist/snapshots are preserved untouched);
#   4. reset failed units and start in the proven safe order:
#        jack2 -> verify jack_lsp -> zynthian-bridge -> zynthian (no webui)
#        -> wait ~12 s -> zynthian-webui -> wait for HTTP /api/state;
#   5. verify services active, jack_lsp, /api/state, bridge socket, UI process,
#      then run ops/check.sh on the host; exit non-zero if still unhealthy.
#
# Usage:
#   bash ops/recover-box.sh [--status] [--no-kill]
#
#   --status   read-only report (no changes); exit 0 only if healthy
#   --no-kill  graceful systemctl stops only; skip SIGKILL/pkill escalation
#
# See docs/DEPLOYMENT.md and .agents/skills/box-ops/SKILL.md.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

STATUS_ONLY=0
NO_KILL=0
usage() {
	sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'
}
for arg in "$@"; do
	case "$arg" in
		--status|--dry-run) STATUS_ONLY=1 ;;
		--no-kill) NO_KILL=1 ;;
		-h|--help)
			usage
			exit 0
			;;
		*)
			echo "usage: bash ops/recover-box.sh [--status] [--no-kill]" >&2
			exit 2
			;;
	esac
done

export ZRUN_TIMEOUT="${ZRUN_TIMEOUT:-200}"
TS="$(date +%Y%m%d-%H%M%S)"

echo "== recover-box (${ZUSER}@${ZHOST})"
if ! {
	zremote_prelude
	printf 'STATUS_ONLY=%s\nNO_KILL=%s\nTS=%s\n' "$STATUS_ONLY" "$NO_KILL" "$TS"
	cat <<'EOF'
set -u
STATUS_ONLY=${STATUS_ONLY:-0}
NO_KILL=${NO_KILL:-0}
TS=${TS:-$(date +%Y%m%d-%H%M%S)}
PY=/zynthian/venv/bin/python3
[ -x "$PY" ] || PY=python3
TARGET=/zynthian/zynthian-ui/zynautoconnect/zynthian_autoconnect.py
TARGET_DRAIN=/zynthian/zynthian-ui/zyngine/zynthian_engine_zynaddsubfx.py
SNAP_DIR=/zynthian/zynthian-my-data/snapshots
LAST_STATE="${SNAP_DIR}/last_state.zss"
BACKUP_DIR=/root/backups

validate_last_state() {
	local f="$1"
	"$PY" - "$f" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        data = json.load(fh)
except Exception:
    sys.exit(1)
if not isinstance(data, dict):
    sys.exit(1)
chains = data.get("chains")
if not isinstance(chains, dict):
    sys.exit(1)
for chain in chains.values():
    if not isinstance(chain, dict):
        sys.exit(1)
    slots = chain.get("slots")
    if slots is not None and not isinstance(slots, list):
        sys.exit(1)
    if isinstance(slots, list) and any(not isinstance(s, dict) for s in slots):
        sys.exit(1)
    zctrls = chain.get("zctrls")
    if zctrls is not None and not isinstance(zctrls, (dict, list)):
        sys.exit(1)
sys.exit(0)
PY
}

handle_last_state() {
	if [ ! -e "$LAST_STATE" ]; then
		say "last_state.zss: absent"
		return 0
	fi
	if validate_last_state "$LAST_STATE"; then
		say "last_state.zss: valid (kept)"
	else
		mkdir -p "$BACKUP_DIR"
		dest="${BACKUP_DIR}/last_state.zss.corrupt-${TS}"
		if [ -e "$dest" ]; then
			dest="${dest}-$$"
		fi
		if mv "$LAST_STATE" "$dest"; then
			say "moved corrupt last_state.zss -> ${dest}"
		else
			say "WARNING: could not move corrupt last_state.zss"
		fi
	fi
}

REPORT_FAILS=0
report_fail() {
	REPORT_FAILS=$((REPORT_FAILS + 1))
	printf '  FAIL: %s\n' "$*"
}

report_status() {
	local vnc_required="${1:-0}" s st jports n body decks found lock
	REPORT_FAILS=0
	echo "--- services"
	for s in jack2 zynthian-bridge zynthian zynthian-webui vncserver0; do
		st=$(systemctl is-active "$s.service" 2>/dev/null || true)
		printf '  %-16s %s\n' "$s" "${st:-unknown}"
		case "$s" in
			vncserver0)
				if [ "$vnc_required" = 1 ] && [ "$st" != active ]; then
					report_fail "vncserver0.service is ${st:-unknown}"
				fi
				;;
			*)
				[ "$st" = active ] || report_fail "${s}.service is ${st:-unknown}"
				;;
		esac
	done
	echo "--- jack"
	if jports=$(timeout 5 jack_lsp 2>/dev/null); then
		n=$(printf '%s\n' "$jports" | awk 'NF {n++} END {print n+0}')
		if [ "$n" -gt 0 ]; then
			printf '  jack_lsp: ok (%s ports)\n' "$n"
		else
			printf '  jack_lsp: empty\n'
			report_fail "jack_lsp returned no ports"
		fi
	else
		printf '  jack_lsp: FAILED (timeout or server unavailable)\n'
		report_fail "jack_lsp did not respond within 5s"
	fi
	echo "--- bridge + UI"
	if [ -S /run/zynthian-bridge/seq.sock ]; then
		printf '  bridge socket: present\n'
	else
		printf '  bridge socket: MISSING\n'
		report_fail "bridge socket /run/zynthian-bridge/seq.sock missing"
	fi
	if pgrep -f '[z]ynthian_main\.py' >/dev/null 2>&1; then
		printf '  zynthian_main: running\n'
	else
		printf '  zynthian_main: MISSING\n'
		report_fail "zynthian_main.py is not running"
	fi
	if body=$(timeout 8 curl -fsS --max-time 5 http://127.0.0.1:8088/api/state 2>/dev/null); then
		decks=$(printf '%s' "$body" | "$PY" -c '
import json
import sys

try:
    d = json.load(sys.stdin)
    chains = (d.get("zynthian") or {}).get("chains") or []
    print(sum(1 for c in chains if c.get("id") != 0))
except Exception:
    print("?")
' 2>/dev/null || echo "?")
		printf '  http /api/state: ok (decks=%s)\n' "$decks"
	else
		printf '  http /api/state: FAILED\n'
		report_fail "HTTP /api/state did not respond"
	fi
	echo "--- xrun guard"
	if grep -q '^# >>> webui-xrun-guard: begin >>>$' "$TARGET" 2>/dev/null &&
		grep -q '^# <<< webui-xrun-guard <<<$' "$TARGET" 2>/dev/null; then
		printf '  guard: installed\n'
	else
		printf '  guard: absent\n'
	fi
	echo "--- pty drain"
	if grep -qE '^[[:space:]]*# >>> webui-zynaddsubfx-pty-drain: begin >>>$' "$TARGET_DRAIN" 2>/dev/null &&
		grep -qE '^[[:space:]]*# <<< webui-zynaddsubfx-pty-drain <<<$' "$TARGET_DRAIN" 2>/dev/null; then
		printf '  pty drain: installed\n'
	else
		printf '  pty drain: absent\n'
	fi
	echo "--- X locks"
	found=0
	for lock in /tmp/.X*-lock; do
		[ -e "$lock" ] || continue
		found=1
		printf '  %s: pid=%s\n' "$lock" "$(tr -dc '0-9' <"$lock" 2>/dev/null)"
	done
	[ "$found" = 1 ] || printf '  none\n'
	echo "--- last_state"
	if [ ! -e "$LAST_STATE" ]; then
		printf '  absent\n'
	elif validate_last_state "$LAST_STATE"; then
		printf '  valid (kept)\n'
	else
		printf '  CORRUPT (would move to %s)\n' "$BACKUP_DIR"
	fi
	if [ "$REPORT_FAILS" -eq 0 ]; then
		echo "recover-box: box is healthy"
		return 0
	fi
	echo "recover-box: ${REPORT_FAILS} problem(s) detected"
	return 1
}

if [ "$STATUS_ONLY" = 1 ]; then
	say "read-only status (--status)"
	report_status 0
	exit $?
fi

VNC_WAS_ACTIVE=0
systemctl is-active --quiet vncserver0.service && VNC_WAS_ACTIVE=1

say "== quiesce =="
QUIESCE_RC=0
stop_unit_bounded zynthian-webui.service 24 "$NO_KILL" || QUIESCE_RC=1
stop_unit_bounded zynthian.service 40 "$NO_KILL" || QUIESCE_RC=1
stop_unit_bounded zynthian-bridge.service 20 "$NO_KILL" || QUIESCE_RC=1
if [ "$VNC_WAS_ACTIVE" = 1 ]; then
	stop_unit_bounded vncserver0.service 16 "$NO_KILL" || QUIESCE_RC=1
fi
stop_unit_bounded jack2.service 16 "$NO_KILL" || QUIESCE_RC=1

if [ "$NO_KILL" = 1 ]; then
	if [ "$QUIESCE_RC" != 0 ]; then
		say "ERROR: graceful stop incomplete (--no-kill); not force-killing anything"
		exit 1
	fi
	say "--no-kill: services stopped gracefully; skipping leftover process kills"
else
	say "== kill leftover processes =="
	kill_matching() {
		local desc="$1" mode="$2" pat="$3"
		if [ "$mode" = x ]; then
			if pgrep -x "$pat" >/dev/null 2>&1; then
				say "killing leftover ${desc}"
				pkill -9 -x "$pat" >/dev/null 2>&1 || true
			fi
		else
			if pgrep -f "$pat" >/dev/null 2>&1; then
				say "killing leftover ${desc}"
				pkill -9 -f "$pat" >/dev/null 2>&1 || true
			fi
		fi
	}
	kill_matching "zynthian_main.py" f '[z]ynthian_main\.py'
	kill_matching "zynthian.sh" f '[z]ynthian\.sh'
	for comm in zynaddsubfx jalv jackd Xorg xinit startx x11vnc zynthian-webui zynthian-bridge; do
		kill_matching "$comm" x "$comm"
	done
	sleep 0.5
	LEFTOVER=0
	if pgrep -f '[z]ynthian_main\.py' >/dev/null 2>&1; then LEFTOVER=$((LEFTOVER + 1)); fi
	if pgrep -f '[z]ynthian\.sh' >/dev/null 2>&1; then LEFTOVER=$((LEFTOVER + 1)); fi
	for comm in zynaddsubfx jalv jackd Xorg xinit startx x11vnc zynthian-webui zynthian-bridge; do
		if pgrep -x "$comm" >/dev/null 2>&1; then LEFTOVER=$((LEFTOVER + 1)); fi
	done
	if [ "$LEFTOVER" != 0 ]; then
		say "WARNING: ${LEFTOVER} leftover process group(s) still present after SIGKILL"
	else
		say "no leftover UI/engine/jackd/X processes"
	fi
fi

say "== clean stale X locks/sockets =="
clean_stale_x_locks

say "== last_state check =="
handle_last_state

say "== start stack (safe order) =="
for s in jack2 zynthian-bridge zynthian zynthian-webui vncserver0; do
	systemctl reset-failed "$s.service" >/dev/null 2>&1 || true
done

say "starting jack2.service"
timeout 5 systemctl start --no-block jack2.service || true
if ! wait_unit_active jack2.service 40; then
	say "ERROR: jack2.service did not become active"
	journalctl -u jack2.service -n 25 --no-pager | sed 's/^/  /'
	exit 1
fi
jok=0
for _ in 1 2 3 4 5; do
	if timeout 5 jack_lsp >/dev/null 2>&1; then
		jok=1
		break
	fi
	sleep 0.5
done
if [ "$jok" != 1 ]; then
	say "ERROR: jack_lsp did not respond after starting jack2"
	journalctl -u jack2.service -n 25 --no-pager | sed 's/^/  /'
	exit 1
fi
say "jack2 active, jack_lsp responsive"

say "starting zynthian-bridge.service"
timeout 5 systemctl start --no-block zynthian-bridge.service || true
ok=0
for _ in $(seq 1 40); do
	if systemctl is-active --quiet zynthian-bridge.service &&
		[ -S /run/zynthian-bridge/seq.sock ]; then
		ok=1
		break
	fi
	sleep 0.25
done
if [ "$ok" != 1 ]; then
	say "ERROR: zynthian-bridge did not become active with /run/zynthian-bridge/seq.sock"
	journalctl -u zynthian-bridge.service -n 25 --no-pager | sed 's/^/  /'
	exit 1
fi
say "zynthian-bridge active, socket ready"

if systemctl is-active --quiet zynthian-webui.service; then
	say "stopping zynthian-webui.service before UI start (safe order)"
	stop_unit_bounded zynthian-webui.service 24 0 || {
		say "ERROR: could not stop zynthian-webui.service"
		exit 1
	}
fi
say "starting zynthian.service (without webui)"
timeout 5 systemctl start --no-block zynthian.service || true
if ! wait_unit_active zynthian.service 60; then
	say "ERROR: zynthian.service did not become active"
	journalctl -u zynthian.service -n 25 --no-pager | sed 's/^/  /'
	exit 1
fi
say "waiting 12s for Zynthian UI/driver"
sleep 12
ok=0
for _ in $(seq 1 32); do
	if pgrep -f '[z]ynthian_main\.py' >/dev/null 2>&1; then
		ok=1
		break
	fi
	sleep 0.25
done
if [ "$ok" = 1 ]; then
	say "zynthian_main.py running"
else
	say "WARNING: zynthian_main.py not seen after 20s"
fi

say "starting zynthian-webui.service"
timeout 5 systemctl start --no-block zynthian-webui.service || true
ok=0
for _ in $(seq 1 60); do
	if systemctl is-active --quiet zynthian-webui.service &&
		curl -fsS --max-time 2 http://127.0.0.1:8088/api/state >/dev/null 2>&1; then
		ok=1
		break
	fi
	sleep 0.5
done
if [ "$ok" != 1 ]; then
	say "ERROR: zynthian-webui /api/state did not respond"
	journalctl -u zynthian-webui.service -n 25 --no-pager | sed 's/^/  /'
	exit 1
fi
say "zynthian-webui active, HTTP /api/state responding"

saved_decks=0
if [ -f /zynthian/zynthian-my-data/webui-decks.json ]; then
	saved_decks=$("$PY" -c 'import json; d=json.load(open("/zynthian/zynthian-my-data/webui-decks.json")); print(len(d.get("decks", [])))' 2>/dev/null || echo 0)
fi
if [ "${saved_decks:-0}" -gt 0 ]; then
	say "waiting for deck restore (${saved_decks} saved deck(s))"
	restored=0
	for _ in $(seq 1 60); do
		n=$(timeout 5 curl -s http://127.0.0.1:8088/api/state 2>/dev/null | "$PY" -c '
import json
import sys

try:
    d = json.load(sys.stdin)
    chains = (d.get("zynthian") or {}).get("chains") or []
    print(sum(1 for c in chains if c.get("id") != 0))
except Exception:
    print(0)
' 2>/dev/null || echo 0)
		restored=${n:-0}
		[ "$restored" -ge "$saved_decks" ] && break
		sleep 0.5
	done
	if [ "$restored" -ge "$saved_decks" ]; then
		say "decks restored: ${restored}/${saved_decks}"
	else
		say "WARNING: deck restore incomplete: ${restored}/${saved_decks} after 30s"
	fi
	# let the driver's state.json settle before the host check reads it
	sleep 1
fi

if [ "$VNC_WAS_ACTIVE" = 1 ]; then
	say "starting vncserver0.service"
	timeout 5 systemctl start --no-block vncserver0.service || true
	if wait_unit_active vncserver0.service 40; then
		say "vncserver0 active"
	else
		say "WARNING: vncserver0.service did not become active"
	fi
fi

say "== verify =="
if report_status "$VNC_WAS_ACTIVE"; then
	say "recovery complete"
	exit 0
fi
say "ERROR: box still unhealthy after recovery"
exit 1
EOF
} | zrun_script; then
	echo "recover-box: FAILED (remote recovery/verification)" >&2
	exit 1
fi

if [ "$STATUS_ONLY" = 1 ]; then
	echo "recover-box: status OK"
	exit 0
fi

echo
echo "== verify: bash ops/check.sh =="
if ! timeout 60 bash "${OPS_DIR}/check.sh"; then
	echo "recover-box: FAILED (ops/check.sh non-zero)" >&2
	exit 1
fi
echo "recover-box: OK"
