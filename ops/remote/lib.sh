# shellcheck shell=bash
# Remote-side (on the zynthian box) helpers.  Prepended to every upsert
# script by ops/lib.sh:zrun_script, so these functions exist over there.
#
# Everything here is idempotent: running twice in a row must be a no-op,
# and every change bumps $CHANGES so the caller can decide whether a
# daemon restart is warranted.

CHANGES=0
say() { printf '  %s\n' "$*"; }

# upsert_export FILE KEY VALUE
#   Set `export KEY="VALUE"` in FILE (shell envars file).  Replaces the
#   existing declaration in place, appends when absent.
upsert_export() {
	local f="$1" k="$2" v="$3" want
	want=$(printf 'export %s="%s"' "$k" "$v")
	[ -e "$f" ] || : >"$f"

	if grep -q "^export ${k}=" "$f"; then
		if [ "$(grep -m1 "^export ${k}=" "$f")" = "$want" ]; then
			return 0 # already correct
		fi
		python3 - "$f" "$k" "$want" <<'PY'
import sys
path, key, want = sys.argv[1], sys.argv[2], sys.argv[3]
prefix = "export %s=" % key
lines = open(path).read().splitlines()
out, done = [], False
for ln in lines:
    if ln.startswith(prefix):
        if not done:
            out.append(want)
            done = True
        continue
    out.append(ln)
open(path, "w").write("\n".join(out) + "\n")
PY
		say "updated ${k}"
	else
		printf '%s\n' "$want" >>"$f"
		say "added ${k}"
	fi
	CHANGES=$((CHANGES + 1))
}

# upsert_line FILE REGEX NEWLINE
#   Replace the first line of FILE matching extended regex REGEX with
#   NEWLINE; append NEWLINE when nothing matches.
upsert_line() {
	local f="$1" re="$2" want="$3" cur
	[ -e "$f" ] || : >"$f"
	cur=$(grep -m1 -E -- "$re" "$f" || true)
	if [ "$cur" = "$want" ]; then
		return 0
	fi
	python3 - "$f" "$re" "$want" <<'PY'
import re
import sys
path, rx, want = sys.argv[1], sys.argv[2], sys.argv[3]
lines = open(path).read().splitlines()
out, done = [], False
for ln in lines:
    if not done and re.search(rx, ln):
        out.append(want)
        done = True
        continue
    out.append(ln)
if not done:
    out.append(want)
open(path, "w").write("\n".join(out) + "\n")
PY
	say "set $(basename "$f"): ${want}"
	CHANGES=$((CHANGES + 1))
}

# ensure_block FILE MARKER CONTENT
#   Keep CONTENT between the two marker lines:
#       # >>> MARKER >>>   ...   # <<< MARKER <<<
#   Idempotent; replaces the block if its body differs.
ensure_block() {
	local f="$1" marker="$2" content="$3"
	local begin="# >>> ${marker} >>>" end="# <<< ${marker} <<<"
	local tmp
	tmp=$(mktemp)
	{
		[ -e "$f" ] && awk -v b="$begin" -v e="$end" '
			$0 == b { skip = 1; next }
			$0 == e { skip = 0; next }
			!skip { print }
		' "$f"
		printf '%s\n%s\n%s\n' "$begin" "$content" "$end"
	} >"$tmp"
	if [ -e "$f" ] && cmp -s "$tmp" "$f"; then
		rm -f "$tmp"
		return 0
	fi
	mkdir -p "$(dirname "$f")"
	cp "$tmp" "$f"
	rm -f "$tmp"
	say "wrote block '${marker}' in ${f}"
	CHANGES=$((CHANGES + 1))
}

# ensure_kv FILE KEY VALUE  (for simple KEY=VALUE files, no `export`)
ensure_kv() {
	local f="$1" k="$2" v="$3"
	[ -e "$f" ] || : >"$f"
	if grep -q "^${k}=" "$f"; then
		[ "$(grep -m1 "^${k}=" "$f")" = "${k}=${v}" ] && return 0
	fi
	upsert_line "$f" "^${k}=" "${k}=${v}"
}

# set_service_exec SERVICE UNITFILE
#   Rewrite ExecStart= of a systemd unit to the given line (no reload).
# (kept small on purpose: upsert_line covers it)

# reload_if_changed SYSTEMD_UNIT [--restart]
#   daemon-reload + restart only when $CHANGES > 0 since the last call.
reload_if_changed() {
	local unit="$1" mode="${2:-restart}"
	if [ "$CHANGES" -eq 0 ]; then
		say "no change (${unit} untouched)"
		return 0
	fi
	systemctl daemon-reload
	if [ "$mode" = "restart" ]; then
		systemctl restart "$unit"
	else
		systemctl reload-or-restart "$unit"
	fi
	say "restarted ${unit}"
	CHANGES=0
}

# backup_once FILE
#   Keep a single timestamped backup of FILE before the first modification.
backup_once() {
	local f="$1"
	[ -e "$f" ] || return 0
	[ -e "${f}.orig" ] && return 0
	cp -a "$f" "${f}.orig"
	say "backed up ${f} -> ${f}.orig"
}

# unit_state SERVICE
#   Print the systemd ActiveState of SERVICE (empty if unknown).
unit_state() {
	systemctl show -p ActiveState --value "$1" 2>/dev/null || true
}

# wait_unit_inactive SERVICE ITERATIONS (0.25 s each)
#   True once SERVICE is inactive/failed.
wait_unit_inactive() {
	local unit="$1" iters="$2" i=0 st
	while [ "$i" -lt "$iters" ]; do
		st=$(unit_state "$unit")
		case "$st" in
			inactive|failed) return 0 ;;
		esac
		sleep 0.25
		i=$((i + 1))
	done
	return 1
}

# wait_unit_active SERVICE ITERATIONS (0.25 s each)
#   True once SERVICE is active.
wait_unit_active() {
	local unit="$1" iters="$2" i=0
	while [ "$i" -lt "$iters" ]; do
		systemctl is-active --quiet "$unit" && return 0
		sleep 0.25
		i=$((i + 1))
	done
	return 1
}

# stop_unit_bounded SERVICE ITERATIONS [NO_KILL]
#   `systemctl stop --no-block`, wait, then SIGKILL the unit unless NO_KILL=1.
#   Always bounded; true once the unit is inactive/failed.
stop_unit_bounded() {
	local unit="$1" iters="${2:-20}" no_kill="${3:-0}" st
	st=$(unit_state "$unit")
	case "$st" in
		inactive|failed|"") return 0 ;;
	esac
	say "stopping ${unit}"
	timeout 5 systemctl stop --no-block "$unit" >/dev/null 2>&1 || true
	if wait_unit_inactive "$unit" "$iters"; then
		say "  ${unit} stopped"
		return 0
	fi
	if [ "$no_kill" = 1 ]; then
		say "  ${unit} did not stop gracefully (--no-kill)"
		return 1
	fi
	say "  ${unit} still ${st}; SIGKILL"
	systemctl kill -s SIGKILL "$unit" >/dev/null 2>&1 || true
	if wait_unit_inactive "$unit" 24; then
		say "  ${unit} killed"
		return 0
	fi
	say "  ${unit} is still active after SIGKILL"
	return 1
}

# clean_stale_x_locks
#   Remove /tmp/.X*-lock and /tmp/.X11-unix/X* whose owner is not a live Xorg.
clean_stale_x_locks() {
	local lock sock n pid comm
	for lock in /tmp/.X*-lock; do
		[ -e "$lock" ] || continue
		n=${lock#/tmp/.X}
		n=${n%-lock}
		pid=$(tr -dc '0-9' <"$lock" 2>/dev/null || true)
		comm=""
		if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
			comm=$(cat "/proc/$pid/comm" 2>/dev/null || true)
		fi
		if [ "$comm" = "Xorg" ]; then
			say "keeping live X display :${n} (pid ${pid})"
		else
			rm -f "$lock" "/tmp/.X11-unix/X${n}" 2>/dev/null || true
			say "removed stale X lock/socket :${n}"
		fi
	done
	for sock in /tmp/.X11-unix/X*; do
		[ -S "$sock" ] || continue
		n=${sock##*/X}
		if [ ! -e "/tmp/.X${n}-lock" ]; then
			rm -f "$sock" 2>/dev/null || true
			say "removed orphan X socket :${n}"
		fi
	done
}
