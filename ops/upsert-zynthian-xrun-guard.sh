#!/usr/bin/env bash
# Patch Zynthian's JACK XRUN callback and drain the ZynAddSubFX pexpect pty so
# an XRUN burst cannot turn into a Python logging storm or a pty write
# deadlock that wedges jackd.
#
# Target 1: /zynthian/zynthian-ui/zynautoconnect/zynthian_autoconnect.py
# The original `cb_jack_xrun(delayed_usecs)` keeps the `xruns` counter and
# `state_manager.status_xrun` semantics, but logs only the first XRUN and then
# at most one aggregated warning every ~2 s with a suppressed count.  The
# patched function is wrapped in stable markers:
#
#   # >>> webui-xrun-guard: begin >>>
#   ...
#   # <<< webui-xrun-guard <<<
#
# Target 2: /zynthian/zynthian-ui/zyngine/zynthian_engine_zynaddsubfx.py
# Right after `self.start()` in `__init__` (before `self.reset()`), a daemon
# thread named `webui-zynaddsubfx-pty-drain` duplicates `self.proc.child_fd`
# and continuously reads/discards output in 64 KiB chunks until EOF/OSError,
# closing the duplicate fd in `finally`.  Only ZynAddSubFX is drained (other
# engines use pexpect prompts for IPC).  The inserted block is wrapped in
# stable markers:
#
#   # >>> webui-zynaddsubfx-pty-drain: begin >>>
#   ...
#   # <<< webui-zynaddsubfx-pty-drain <<<
#
# The patches are idempotent: re-running with the same content is a no-op.
# `--revert` restores BOTH original backups byte-for-byte and keeps them (so
# re-applying works later).  Backups are kept once and never overwritten:
#   /zynthian/zynthian-ui/zynautoconnect/zynthian_autoconnect.py.orig
#   /root/backups/zynthian_autoconnect.py.orig
#   /zynthian/zynthian-ui/zyngine/zynthian_engine_zynaddsubfx.py.orig
#   /root/backups/zynthian_engine_zynaddsubfx.py.orig
#
# Usage:
#   bash ops/upsert-zynthian-xrun-guard.sh [--restart]
#   bash ops/upsert-zynthian-xrun-guard.sh --revert [--restart]
#
# Default apply only edits the files (and py_compiles them); activate with a
# safe warm restart (`--restart` or `ops/recover-box.sh`).  `--restart` uses
# the verified warm order: stop webui -> stop/kill zynthian -> clean stale X
# locks -> start zynthian WITHOUT webui -> wait ~12 s -> start webui -> verify
# HTTP + `timeout 5 jack_lsp`.  It never restarts jack2 or the bridge.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

REVERT=0
RESTART=0
usage() {
	sed -n '2,44p' "$0" | sed 's/^# \{0,1\}//'
}
for arg in "$@"; do
	case "$arg" in
		--revert) REVERT=1 ;;
		--restart) RESTART=1 ;;
		-h|--help)
			usage
			exit 0
			;;
		*)
			echo "usage: bash ops/upsert-zynthian-xrun-guard.sh [--revert] [--restart]" >&2
			exit 2
			;;
	esac
done

export ZRUN_TIMEOUT="${ZRUN_TIMEOUT:-150}"

echo "== upsert-zynthian-xrun-guard + pty drain (${ZUSER}@${ZHOST})"
if ! {
	zremote_prelude
	printf 'REVERT=%s\nRESTART=%s\n' "$REVERT" "$RESTART"
	cat <<'EOF'
set -u
TARGET_GUARD=/zynthian/zynthian-ui/zynautoconnect/zynthian_autoconnect.py
TARGET_DRAIN=/zynthian/zynthian-ui/zyngine/zynthian_engine_zynaddsubfx.py
ORIG_GUARD="${TARGET_GUARD}.orig"
ORIG_DRAIN="${TARGET_DRAIN}.orig"
ROOT_BACKUP_GUARD=/root/backups/zynthian_autoconnect.py.orig
ROOT_BACKUP_DRAIN=/root/backups/zynthian_engine_zynaddsubfx.py.orig
PY=/zynthian/venv/bin/python3
[ -x "$PY" ] || PY=python3

BEGIN_MARKER='# >>> webui-xrun-guard: begin >>>'
END_MARKER='# <<< webui-xrun-guard <<<'
DRAIN_BEGIN_MARKER='# >>> webui-zynaddsubfx-pty-drain: begin >>>'
DRAIN_END_MARKER='# <<< webui-zynaddsubfx-pty-drain <<<'

for target in "$TARGET_GUARD" "$TARGET_DRAIN"; do
	[ -f "$target" ] || {
		say "ERROR: $target not found"
		exit 1
	}
done

ensure_backups() {
	local target="$1" orig="$2" root="$3"
	# Called only while target still holds the unpatched original.
	mkdir -p /root/backups || {
		say "ERROR: could not create /root/backups"
		return 1
	}
	if [ ! -e "$orig" ]; then
		if [ -e "$root" ]; then
			cp -a "$root" "$orig" || {
				say "ERROR: could not restore backup ${orig} from ${root}"
				return 1
			}
			say "restored backup ${orig} from ${root}"
		else
			cp -a "$target" "$orig" || {
				say "ERROR: could not back up ${target} -> ${orig}"
				return 1
			}
			say "backed up ${target} -> ${orig}"
		fi
	fi
	if [ ! -e "$root" ]; then
		cp -a "$orig" "$root" || {
			say "ERROR: could not back up ${target} -> ${root}"
			return 1
		}
		say "backed up ${target} -> ${root}"
	fi
}

find_backup() {
	if [ -f "$1" ]; then
		printf '%s\n' "$1"
	elif [ -f "$2" ]; then
		printf '%s\n' "$2"
	fi
}

revert_file() {
	local target="$1" src="$2"
	if cmp -s "$src" "$target"; then
		say "already at original ${target} (no change)"
	else
		cp -p "$src" "$target" || {
			say "ERROR: could not restore ${target} from ${src}"
			return 1
		}
		say "restored ${target} from ${src} (backup kept)"
	fi
	cmp -s "$src" "$target" || {
		say "ERROR: restored file differs from backup (${target})"
		return 1
	}
}

if [ "$REVERT" = 1 ]; then
	SRC_GUARD=$(find_backup "$ORIG_GUARD" "$ROOT_BACKUP_GUARD")
	SRC_DRAIN=$(find_backup "$ORIG_DRAIN" "$ROOT_BACKUP_DRAIN")
	if [ -z "$SRC_GUARD" ] || [ -z "$SRC_DRAIN" ]; then
		say "ERROR: missing backup (${ORIG_GUARD} / ${ROOT_BACKUP_GUARD} and ${ORIG_DRAIN} / ${ROOT_BACKUP_DRAIN}); cannot revert both"
		exit 1
	fi
	revert_file "$TARGET_GUARD" "$SRC_GUARD" || exit 1
	revert_file "$TARGET_DRAIN" "$SRC_DRAIN" || exit 1
	"$PY" -m py_compile "$TARGET_GUARD" || {
		say "ERROR: py_compile failed after revert (${TARGET_GUARD})"
		exit 1
	}
	"$PY" -m py_compile "$TARGET_DRAIN" || {
		say "ERROR: py_compile failed after revert (${TARGET_DRAIN})"
		exit 1
	}
	say "py_compile OK (${PY})"
else
	GUARD_MARKER_PRESENT=0
	if grep -q "^${BEGIN_MARKER}$" "$TARGET_GUARD" 2>/dev/null; then
		GUARD_MARKER_PRESENT=1
	fi
	DRAIN_MARKER_PRESENT=0
	if grep -qE "^[[:space:]]*${DRAIN_BEGIN_MARKER}$" "$TARGET_DRAIN" 2>/dev/null; then
		DRAIN_MARKER_PRESENT=1
	fi
	TMPD=$(mktemp -d /tmp/xrun-guard.XXXXXX) || {
		say "ERROR: could not create temp dir"
		exit 1
	}
	trap 'rm -rf "$TMPD"' EXIT
	NEW_GUARD="${TMPD}/zynthian_autoconnect.py"
	NEW_DRAIN="${TMPD}/zynthian_engine_zynaddsubfx.py"
	"$PY" - "$TARGET_GUARD" "$NEW_GUARD" <<'PY'
import re
import sys

src_path, dst_path = sys.argv[1], sys.argv[2]
with open(src_path, "r", encoding="utf-8") as fh:
    text = fh.read()
lines = text.splitlines(keepends=True)

BEGIN = "# >>> webui-xrun-guard: begin >>>"
END = "# <<< webui-xrun-guard <<<"
BLOCK = [
    BEGIN,
    "import time",
    "",
    "_XRUN_LOG_INTERVAL = 2.0",
    "_xrun_log_last = 0.0",
    "_xrun_log_suppressed = 0",
    "_xrun_logged_any = False",
    "",
    "",
    "def cb_jack_xrun(delayed_usecs: float):",
    '    """Jack xrun callback',
    "",
    "    delayed_usecs : Period of delay caused by last jack xrun",
    '    """',
    "",
    "    global xruns, _xrun_log_last, _xrun_log_suppressed, _xrun_logged_any",
    "",
    "    if not state_manager.power_save_mode and not paused_flag:",
    "        xruns += 1",
    "        if delayed_usecs:",
    "            state_manager.status_xrun = 2",
    "        else:",
    "            state_manager.status_xrun = 1",
    "",
    "        if not _xrun_logged_any:",
    "            _xrun_logged_any = True",
    "            _xrun_log_last = time.monotonic()",
    "            logger.warning(",
    '                "Jack Audio XRUN! =>count: %s, delay: %sus", xruns, delayed_usecs',
    "            )",
    "        else:",
    "            now = time.monotonic()",
    "            elapsed = now - _xrun_log_last",
    "            if elapsed >= _XRUN_LOG_INTERVAL:",
    "                suppressed = _xrun_log_suppressed",
    "                _xrun_log_suppressed = 0",
    "                _xrun_log_last = now",
    "                logger.warning(",
    '                    "Jack Audio XRUN! =>count: %s, delay: %sus (suppressed %s in %.1fs)",',
    "                    xruns,",
    "                    delayed_usecs,",
    "                    suppressed,",
    "                    elapsed,",
    "                )",
    "            else:",
    "                _xrun_log_suppressed += 1",
    END,
]
block_lines = [line + "\n" for line in BLOCK]


def is_marker(line, marker):
    return line.rstrip("\r\n") == marker


begins = [i for i, line in enumerate(lines) if is_marker(line, BEGIN)]
ends = [i for i, line in enumerate(lines) if is_marker(line, END)]
if begins or ends:
    if len(begins) != 1 or len(ends) != 1 or ends[0] <= begins[0]:
        sys.exit("marker block is malformed (expected exactly one begin/end pair)")
    new_lines = lines[: begins[0]] + block_lines + lines[ends[0] + 1 :]
else:
    defs = [
        i
        for i, line in enumerate(lines)
        if re.match(r"^def\s+cb_jack_xrun\s*\(", line)
    ]
    if len(defs) != 1:
        sys.exit(f"expected exactly one top-level def cb_jack_xrun, found {len(defs)}")
    start = defs[0]
    last_body = start
    i = start + 1
    while i < len(lines):
        line = lines[i]
        if line.strip() == "":
            i += 1
            continue
        if line[0] in " \t":
            last_body = i
            i += 1
            continue
        break
    if last_body == start:
        sys.exit("cb_jack_xrun has no indented body to replace")
    new_lines = lines[:start] + block_lines + lines[last_body + 1 :]

with open(dst_path, "w", encoding="utf-8") as fh:
    fh.write("".join(new_lines))
PY
	if [ ! -f "$NEW_GUARD" ]; then
		say "ERROR: guard patch generation failed"
		exit 1
	fi
	"$PY" - "$TARGET_DRAIN" "$NEW_DRAIN" <<'PY'
import re
import sys

src_path, dst_path = sys.argv[1], sys.argv[2]
with open(src_path, "r", encoding="utf-8") as fh:
    text = fh.read()
lines = text.splitlines(keepends=True)

BEGIN = "# >>> webui-zynaddsubfx-pty-drain: begin >>>"
END = "# <<< webui-zynaddsubfx-pty-drain <<<"
BODY = [
    "try:",
    "    import os as _webui_os",
    "    import threading as _webui_threading",
    "",
    "    _webui_pty_fd = _webui_os.dup(self.proc.child_fd)",
    "",
    "    def _webui_zynaddsubfx_pty_drain(fd):",
    "        try:",
    "            while True:",
    "                try:",
    "                    chunk = _webui_os.read(fd, 65536)",
    "                except OSError:",
    "                    break",
    "                if not chunk:",
    "                    break",
    "        finally:",
    "            try:",
    "                _webui_os.close(fd)",
    "            except OSError:",
    "                pass",
    "",
    "    _webui_threading.Thread(",
    "        target=_webui_zynaddsubfx_pty_drain,",
    "        args=(_webui_pty_fd,),",
    '        name="webui-zynaddsubfx-pty-drain",',
    "        daemon=True,",
    "    ).start()",
    "except Exception:",
    "    pass",
]


def build_block(indent):
    block = [indent + BEGIN + "\n"]
    for body_line in BODY:
        block.append((indent + body_line if body_line else "") + "\n")
    block.append(indent + END + "\n")
    return block


begins = [i for i, line in enumerate(lines) if line.strip() == BEGIN]
ends = [i for i, line in enumerate(lines) if line.strip() == END]
if begins or ends:
    if len(begins) != 1 or len(ends) != 1 or ends[0] <= begins[0]:
        sys.exit("drain marker block is malformed (expected exactly one begin/end pair)")
    indent = re.match(r"^([ \t]*)", lines[begins[0]]).group(1)
    new_lines = lines[: begins[0]] + build_block(indent) + lines[ends[0] + 1 :]
else:
    anchors = [
        i
        for i, line in enumerate(lines)
        if re.match(r"^([ \t]*)self\.start\(\)[ \t]*(?:#.*)?$", line)
    ]
    if len(anchors) != 1:
        sys.exit(f"expected exactly one self.start() anchor, found {len(anchors)}")
    start = anchors[0]
    indent = re.match(r"^([ \t]*)", lines[start]).group(1)
    j = start + 1
    while j < len(lines) and lines[j].strip() == "":
        j += 1
    if j >= len(lines) or lines[j].rstrip("\r\n") != indent + "self.reset()":
        sys.exit("self.start() is not followed by self.reset(); refusing to patch")
    new_lines = lines[: start + 1] + build_block(indent) + lines[start + 1 :]

with open(dst_path, "w", encoding="utf-8") as fh:
    fh.write("".join(new_lines))
PY
	if [ ! -f "$NEW_DRAIN" ]; then
		say "ERROR: drain patch generation failed"
		exit 1
	fi
	NEED_GUARD=0
	NEED_DRAIN=0
	if cmp -s "$TARGET_GUARD" "$NEW_GUARD"; then
		say "xrun guard already applied (no change)"
	else
		NEED_GUARD=1
	fi
	if cmp -s "$TARGET_DRAIN" "$NEW_DRAIN"; then
		say "pty drain already applied (no change)"
	else
		NEED_DRAIN=1
	fi
	if [ "$NEED_GUARD" = 1 ]; then
		if [ "$GUARD_MARKER_PRESENT" = 0 ]; then
			ensure_backups "$TARGET_GUARD" "$ORIG_GUARD" "$ROOT_BACKUP_GUARD" || exit 1
		elif [ ! -e "$ORIG_GUARD" ] && [ ! -e "$ROOT_BACKUP_GUARD" ]; then
			say "WARNING: guard marker present but no backup found"
		fi
	fi
	if [ "$NEED_DRAIN" = 1 ]; then
		if [ "$DRAIN_MARKER_PRESENT" = 0 ]; then
			ensure_backups "$TARGET_DRAIN" "$ORIG_DRAIN" "$ROOT_BACKUP_DRAIN" || exit 1
		elif [ ! -e "$ORIG_DRAIN" ] && [ ! -e "$ROOT_BACKUP_DRAIN" ]; then
			say "WARNING: pty drain marker present but no backup found"
		fi
	fi
	if [ "$NEED_GUARD" = 1 ] || [ "$NEED_DRAIN" = 1 ]; then
		"$PY" -m py_compile "$NEW_GUARD" "$NEW_DRAIN" || {
			say "ERROR: patched candidate failed py_compile"
			exit 1
		}
	fi
	if [ "$NEED_GUARD" = 1 ]; then
		install -m "$(stat -c %a "$TARGET_GUARD")" "$NEW_GUARD" "$TARGET_GUARD" || {
			say "ERROR: could not install patched ${TARGET_GUARD}"
			exit 1
		}
		say "applied xrun guard to ${TARGET_GUARD}"
	fi
	if [ "$NEED_DRAIN" = 1 ]; then
		install -m "$(stat -c %a "$TARGET_DRAIN")" "$NEW_DRAIN" "$TARGET_DRAIN" || {
			say "ERROR: could not install patched ${TARGET_DRAIN}"
			exit 1
		}
		say "applied pty drain to ${TARGET_DRAIN}"
	fi
	grep -q "^${BEGIN_MARKER}$" "$TARGET_GUARD" &&
		grep -q "^${END_MARKER}$" "$TARGET_GUARD" || {
		say "ERROR: guard markers missing after apply"
		exit 1
	}
	grep -qE "^[[:space:]]*${DRAIN_BEGIN_MARKER}$" "$TARGET_DRAIN" &&
		grep -qE "^[[:space:]]*${DRAIN_END_MARKER}$" "$TARGET_DRAIN" || {
		say "ERROR: pty drain markers missing after apply"
		exit 1
	}
	"$PY" -m py_compile "$TARGET_GUARD" || {
		say "ERROR: py_compile failed after apply (${TARGET_GUARD})"
		exit 1
	}
	"$PY" -m py_compile "$TARGET_DRAIN" || {
		say "ERROR: py_compile failed after apply (${TARGET_DRAIN})"
		exit 1
	}
	say "py_compile OK (${PY})"
fi

warm_restart() {
	say "warm restart: stopping zynthian-webui.service first"
	stop_unit_bounded zynthian-webui.service 24 0 || {
		say "ERROR: could not stop zynthian-webui.service"
		return 1
	}
	say "warm restart: stopping zynthian.service"
	stop_unit_bounded zynthian.service 40 0 || {
		say "ERROR: could not stop zynthian.service"
		return 1
	}
	# Zynthian's children should die with the service cgroup; clear leftovers
	# so a wedged engine/client cannot keep JACK blocked.
	if pgrep -f '[z]ynthian_main\.py' >/dev/null 2>&1; then
		say "warm restart: killing leftover zynthian_main.py"
		pkill -9 -f '[z]ynthian_main\.py' >/dev/null 2>&1 || true
		sleep 0.5
	fi
	for comm in zynaddsubfx jalv; do
		if pgrep -x "$comm" >/dev/null 2>&1; then
			say "warm restart: killing leftover ${comm}"
			pkill -9 -x "$comm" >/dev/null 2>&1 || true
		fi
	done
	clean_stale_x_locks
	jok=0
	for _ in 1 2 3; do
		if timeout 5 jack_lsp >/dev/null 2>&1; then
			jok=1
			break
		fi
		sleep 0.5
	done
	if [ "$jok" != 1 ]; then
		say "ERROR: jack_lsp not responsive after stopping Zynthian; run ops/recover-box.sh"
		return 1
	fi
	systemctl reset-failed zynthian.service >/dev/null 2>&1 || true
	say "warm restart: starting zynthian.service (webui stopped)"
	timeout 5 systemctl start --no-block zynthian.service || true
	if ! wait_unit_active zynthian.service 60; then
		say "ERROR: zynthian.service did not become active"
		journalctl -u zynthian.service -n 25 --no-pager | sed 's/^/  /'
		return 1
	fi
	say "warm restart: waiting 12s for Zynthian UI/driver"
	sleep 12
	if pgrep -f '[z]ynthian_main\.py' >/dev/null 2>&1; then
		say "  zynthian_main.py running"
	else
		say "  WARNING: zynthian_main.py not seen after 12s"
	fi
	systemctl reset-failed zynthian-webui.service >/dev/null 2>&1 || true
	say "warm restart: starting zynthian-webui.service"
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
		say "ERROR: zynthian-webui /api/state not ready"
		journalctl -u zynthian-webui.service -n 25 --no-pager | sed 's/^/  /'
		return 1
	fi
	if timeout 5 jack_lsp >/dev/null 2>&1; then
		say "warm restart complete: zynthian + webui active, /api/state + jack_lsp OK"
	else
		say "ERROR: jack_lsp did not respond after warm restart"
		return 1
	fi
}

if [ "$RESTART" = 1 ]; then
	say "explicit --restart requested"
	warm_restart || exit 1
else
	say "file-only change; activate with a safe warm restart:"
	say "  bash ops/upsert-zynthian-xrun-guard.sh --restart"
	say "  (or full recovery: bash ops/recover-box.sh)"
fi
EOF
} | zrun_script; then
	echo "  FAILED: xrun guard/pty drain step did not complete" >&2
	exit 1
fi
