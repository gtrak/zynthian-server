#!/usr/bin/env bash
# Upsert the Python zynseq shim (issue 03): ship zynseq_remote.py, patch
# zynseq.py's loader line to use RpcLibSeq over the issue-02 bridge socket, and
# install the systemd ordering drop-in for zynthian.service.
#
# Deploy ordering (the bridge and the unpatched UI both register a JACK client
# named `zynseq`, so they must never overlap):
#   1. stop zynthian.service,
#   2. build/ship/start the bridge from the current addon tree,
#   3. ship the shim + patch zynseq.py + install the drop-in,
#   4. start zynthian.service.
#
# Idempotent: a second run with nothing changed reports "up to date" and
# restarts nothing.  --revert restores zynseq.py from zynseq.py.orig, removes
# the drop-in, stops/disables the bridge and starts zynthian with the local
# libzynseq.so (the .orig backup is kept for re-apply).
# See docs/DEPLOYMENT.md.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TARGET="aarch64-unknown-linux-gnu.2.28"
ADDON_DIR="$REPO_DIR/addons/zynthian-bridge"
BIN="$ADDON_DIR/target/aarch64-unknown-linux-gnu/release/zynthian-bridge"
SHIM_SRC="$ADDON_DIR/zynseq_remote.py"

REVERT=0
case "${1:-}" in
	--revert) REVERT=1 ;;
	"") ;;
	*)
		echo "usage: bash ops/upsert-zynseq-shim.sh [--revert]" >&2
		exit 2
		;;
esac

echo "== upsert-zynseq-shim (${ZUSER}@${ZHOST})"

if [ "$REVERT" = 1 ]; then
	{
		zremote_prelude
		cat <<'EOF'
ZYNSEQ_PY=/zynthian/zynthian-ui/zynlibs/zynseq/zynseq.py
ZYNSEQ_ORIG=${ZYNSEQ_PY}.orig
DROPIN=/etc/systemd/system/zynthian.service.d/10-zynseq-bridge.conf

stop_zynthian() {
  if systemctl is-active --quiet zynthian.service; then
    say "stopping zynthian.service"
    timeout 30 systemctl stop zynthian.service || {
      say "stop timed out; SIGKILL zynthian.service"
      systemctl kill -s SIGKILL zynthian.service || true
    }
    for _ in $(seq 1 40); do
      systemctl is-active --quiet zynthian.service || break
      sleep 0.5
    done
    if systemctl is-active --quiet zynthian.service; then
      systemctl kill -s SIGKILL zynthian.service || true
      sleep 1
    fi
  fi
}

if [ -f "$ZYNSEQ_ORIG" ]; then
  install -m 644 "$ZYNSEQ_ORIG" "$ZYNSEQ_PY"
  say "restored zynseq.py from zynseq.py.orig (backup kept for re-apply)"
else
  say "WARNING: $ZYNSEQ_ORIG not found — zynseq.py left as-is"
fi

# zynseq.py is unpatched again: stop the bridge before the UI registers the
# `zynseq` JACK client itself.
stop_zynthian

if [ -e "$DROPIN" ]; then
  rm -f "$DROPIN"
  rmdir --ignore-fail-on-non-empty /etc/systemd/system/zynthian.service.d 2>/dev/null || true
  say "removed $DROPIN"
fi
systemctl daemon-reload

if systemctl is-enabled --quiet zynthian-bridge.service 2>/dev/null ||
   systemctl is-active --quiet zynthian-bridge.service; then
  timeout 20 systemctl disable --now zynthian-bridge.service || {
    say "bridge stop timed out; SIGKILL"
    systemctl kill -s SIGKILL zynthian-bridge.service || true
  }
  for _ in $(seq 1 40); do
    systemctl is-active --quiet zynthian-bridge.service || break
    sleep 0.25
  done
  say "stopped and disabled zynthian-bridge.service"
fi

python3 -c 'import py_compile,sys; py_compile.compile(sys.argv[1], cfile="/tmp/zynseq-revert-check.pyc", doraise=True)' "$ZYNSEQ_PY" &&
  say "zynseq.py compiles"

say "starting zynthian.service (local libzynseq.so)"
timeout 45 systemctl start zynthian.service || say "start command returned non-zero (polling)"
ok=0
for _ in $(seq 1 80); do
  if systemctl is-active --quiet zynthian.service; then ok=1; break; fi
  sleep 0.5
done
if [ "$ok" = 1 ]; then
  say "zynthian.service active (reverted to the local library)"
else
  say "zynthian.service did NOT become active"
  journalctl -u zynthian.service -n 30 --no-pager | sed 's/^/  /'
  exit 1
fi
say "zynseq journal lines from the last 60s:"
lines=$(journalctl -u zynthian.service --since "60 seconds ago" --no-pager 2>/dev/null |
  grep -iE 'zynseq|traceback' | tail -20)
if [ -n "$lines" ]; then printf '%s\n' "$lines" | sed 's/^/  /'; else say "  (none)"; fi
EOF
	} | zrun_script
	exit $?
fi

if [ ! -f "$REPO_DIR/vendor/aarch64-linux-gnu/libzynseq.so" ]; then
	echo "  vendor/aarch64-linux-gnu/libzynseq.so missing — run 'bash ops/fetch-vendor-libs.sh' first" >&2
	exit 1
fi
[ -f "$SHIM_SRC" ] || { echo "  $SHIM_SRC missing" >&2; exit 1; }

echo "  building the bridge from the current addon tree ($TARGET)…"
build_log=$(mktemp)
if ! (cd "$ADDON_DIR" && cargo zigbuild --release --target "$TARGET") >"$build_log" 2>&1; then
	grep -v "unable to open library directory" "$build_log" | tail -30 >&2
	rm -f "$build_log"
	echo "  build failed" >&2
	exit 1
fi
grep -v "unable to open library directory" "$build_log" |
	grep -E "^(warning|error)" -A 5 >&2 || true
rm -f "$build_log"
[ -x "$BIN" ] || { echo "  build produced no $BIN" >&2; exit 1; }
echo "  built $(du -h "$BIN" | cut -f1)"

scp -q -o BatchMode=yes -P "$ZPORT" "$BIN" \
	"${ZUSER}@${ZHOST}:/usr/local/bin/zynthian-bridge.new"
scp -q -o BatchMode=yes -P "$ZPORT" "$SHIM_SRC" \
	"${ZUSER}@${ZHOST}:/tmp/zynseq_remote.py.new"

{
	zremote_prelude
	cat <<'EOF'
ZYNSEQ_PY=/zynthian/zynthian-ui/zynlibs/zynseq/zynseq.py
ZYNSEQ_ORIG=${ZYNSEQ_PY}.orig
SHIM_DST=/zynthian/zynthian-ui/zynlibs/zynseq/zynseq_remote.py
SHIM_NEW=/tmp/zynseq_remote.py.new
BIN=/usr/local/bin/zynthian-bridge
BIN_NEW=/usr/local/bin/zynthian-bridge.new
UNIT=/etc/systemd/system/zynthian-bridge.service
UNIT_NEW=/tmp/zynthian-bridge.service.new
DROPIN_DIR=/etc/systemd/system/zynthian.service.d
DROPIN=${DROPIN_DIR}/10-zynseq-bridge.conf
DROPIN_NEW=/tmp/10-zynseq-bridge.conf.new

BRIDGE_CHANGED=0
SHIM_CHANGED=0
PATCH_CHANGED=0
DROPIN_CHANGED=0

# --- compare what would change (before stopping anything) -------------------
new_bin=$(sha256sum "$BIN_NEW" | cut -d' ' -f1)
old_bin=$( [ -f "$BIN" ] && sha256sum "$BIN" | cut -d' ' -f1 || echo none )
[ "$new_bin" = "$old_bin" ] || BRIDGE_CHANGED=1

cat > "$UNIT_NEW" <<'UNITEOF'
[Unit]
Description=Zynthian Bridge (zynseq engine host + Unix-socket RPC)
After=jack2.service
BindsTo=jack2.service
Before=zynthian.service

[Service]
ExecStart=/usr/local/bin/zynthian-bridge
Environment=LD_LIBRARY_PATH=/zynthian/zynthian-ui/zynlibs/zynseq/build
RuntimeDirectory=zynthian-bridge
RuntimeDirectoryMode=0755
WorkingDirectory=/
Restart=always
RestartSec=1

[Install]
WantedBy=multi-user.target
UNITEOF
cmp -s "$UNIT_NEW" "$UNIT" 2>/dev/null || BRIDGE_CHANGED=1

new_shim=$(sha256sum "$SHIM_NEW" | cut -d' ' -f1)
old_shim=$( [ -f "$SHIM_DST" ] && sha256sum "$SHIM_DST" | cut -d' ' -f1 || echo none )
[ "$new_shim" = "$old_shim" ] || SHIM_CHANGED=1

cat > "$DROPIN_NEW" <<'DROPINEOF'
[Unit]
After=zynthian-bridge.service
Wants=zynthian-bridge.service
DROPINEOF
cmp -s "$DROPIN_NEW" "$DROPIN" 2>/dev/null || DROPIN_CHANGED=1

if grep -q '# webui-zynseq-shim: begin' "$ZYNSEQ_PY" &&
   grep -q '# webui-zynseq-shim: end' "$ZYNSEQ_PY"; then
  PATCH_CHANGED=0
else
  PATCH_CHANGED=1
fi

bridge_active=0
systemctl is-active --quiet zynthian-bridge.service && bridge_active=1
zynseq_active=0
systemctl is-active --quiet zynthian.service && zynseq_active=1
need_bridge=$(( BRIDGE_CHANGED || !bridge_active ))

if [ "$BRIDGE_CHANGED" = 0 ] && [ "$SHIM_CHANGED" = 0 ] &&
   [ "$PATCH_CHANGED" = 0 ] && [ "$DROPIN_CHANGED" = 0 ] &&
   [ "$bridge_active" = 1 ] && [ "$zynseq_active" = 1 ]; then
  rm -f "$BIN_NEW" "$SHIM_NEW" "$UNIT_NEW" "$DROPIN_NEW"
  systemctl enable zynthian-bridge.service >/dev/null 2>&1 || true
  say "up to date (bridge active, zynseq.py patched, shim + drop-in current) — no restart"
  exit 0
fi

# --- 1/2. bridge: stop the UI first, then install/start the bridge ----------
if [ "$need_bridge" = 1 ]; then
  if [ "$zynseq_active" = 1 ]; then
    say "stopping zynthian.service (the bridge must own the zynseq JACK client)"
    timeout 30 systemctl stop zynthian.service || {
      say "stop timed out; SIGKILL zynthian.service"
      systemctl kill -s SIGKILL zynthian.service || true
    }
    for _ in $(seq 1 40); do
      systemctl is-active --quiet zynthian.service || break
      sleep 0.5
    done
    if systemctl is-active --quiet zynthian.service; then
      systemctl kill -s SIGKILL zynthian.service || true
      sleep 1
    fi
    zynseq_active=0
  fi

  if [ "$new_bin" != "$old_bin" ]; then
    install -m 755 "$BIN_NEW" "$BIN"
    say "installed /usr/local/bin/zynthian-bridge"
  fi
  if ! cmp -s "$UNIT_NEW" "$UNIT" 2>/dev/null; then
    install -m 644 "$UNIT_NEW" "$UNIT"
    say "updated $UNIT"
  fi
  systemctl daemon-reload
  systemctl enable zynthian-bridge.service >/dev/null 2>&1 || true
  say "starting zynthian-bridge.service"
  timeout 25 systemctl restart zynthian-bridge.service || {
    say "bridge restart returned non-zero; SIGKILL then start"
    systemctl kill -s SIGKILL zynthian-bridge.service || true
    sleep 1
    timeout 25 systemctl start zynthian-bridge.service || true
  }
  ok=0
  for _ in $(seq 1 100); do
    if systemctl is-active --quiet zynthian-bridge.service &&
       [ -S /run/zynthian-bridge/seq.sock ]; then
      ok=1
      break
    fi
    sleep 0.1
  done
  if [ "$ok" != 1 ]; then
    say "bridge FAILED to become active with /run/zynthian-bridge/seq.sock"
    journalctl -u zynthian-bridge.service -n 30 --no-pager | sed 's/^/  /'
    exit 1
  fi
  say "zynthian-bridge active, socket /run/zynthian-bridge/seq.sock ready"
fi

# --- 3. shim module + zynseq.py patch + drop-in -----------------------------
if [ "$SHIM_CHANGED" = 1 ]; then
  install -m 644 "$SHIM_NEW" "$SHIM_DST"
  say "installed zynseq_remote.py"
else
  say "zynseq_remote.py already current"
fi

if [ "$DROPIN_CHANGED" = 1 ]; then
  mkdir -p "$DROPIN_DIR"
  install -m 644 "$DROPIN_NEW" "$DROPIN"
  say "installed $DROPIN"
fi

if [ "$PATCH_CHANGED" = 1 ]; then
  python3 - <<'PY'
import os
import shutil
import sys

path = "/zynthian/zynthian-ui/zynlibs/zynseq/zynseq.py"
orig = path + ".orig"
src = open(path, encoding="utf-8").read()
if "# webui-zynseq-shim: begin" in src and "# webui-zynseq-shim: end" in src:
    print("  zynseq.py already patched")
    sys.exit(0)
if not os.path.exists(orig):
    shutil.copy2(path, orig)
    print("  backed up zynseq.py -> zynseq.py.orig")
lines = src.splitlines(keepends=True)
needle = "self.libseq = ctypes.cdll.LoadLibrary("
idx = [i for i, line in enumerate(lines) if needle in line]
if len(idx) != 1:
    print(f"  ERROR: expected exactly one loader line, found {len(idx)}", file=sys.stderr)
    sys.exit(1)
i = idx[0]
old = lines[i]
indent = old[: len(old) - len(old.lstrip(" \t"))]
loader = old.strip()
lines[i : i + 1] = [
    f"{indent}# webui-zynseq-shim: begin\n",
    f"{indent}try:\n",
    f"{indent}    from zynlibs.zynseq.zynseq_remote import RpcLibSeq\n",
    f"{indent}    self.libseq = RpcLibSeq()\n",
    f"{indent}except Exception:  # fallback to the local library (rollback safety)\n",
    f"{indent}    {loader}\n",
    f"{indent}# webui-zynseq-shim: end\n",
]
with open(path, "w", encoding="utf-8") as f:
    f.write("".join(lines))
print("  patched zynseq.py loader line (RpcLibSeq over RPC, local library fallback)")
PY
else
  say "zynseq.py already patched (marker present)"
fi

if [ "$DROPIN_CHANGED" = 1 ] || [ "$BRIDGE_CHANGED" = 1 ]; then
  systemctl daemon-reload
  say "systemd daemon-reload"
fi

python3 -c 'import py_compile,sys; py_compile.compile(sys.argv[1], cfile="/tmp/zynseq-pyc-check.pyc", doraise=True)' "$ZYNSEQ_PY" || {
  say "ERROR: patched $ZYNSEQ_PY does not compile"
  exit 1
}
python3 -c 'import py_compile,sys; py_compile.compile(sys.argv[1], cfile="/tmp/zynseq-remote-pyc-check.pyc", doraise=True)' "$SHIM_DST" || {
  say "ERROR: $SHIM_DST does not compile"
  exit 1
}
say "py_compile OK: zynseq.py + zynseq_remote.py"

# --- 4. (re)start zynthian on the shim --------------------------------------
if [ "$zynseq_active" = 0 ]; then
  say "starting zynthian.service (patched loader -> RpcLibSeq)"
  timeout 45 systemctl start zynthian.service || say "start command returned non-zero (polling)"
else
  say "restarting zynthian.service to load the shim/drop-in"
  timeout 45 systemctl restart zynthian.service || {
    say "restart timed out; SIGKILL then start"
    systemctl kill -s SIGKILL zynthian.service || true
    sleep 1
    timeout 45 systemctl start zynthian.service || true
  }
fi
ok=0
for _ in $(seq 1 80); do
  if systemctl is-active --quiet zynthian.service; then ok=1; break; fi
  sleep 0.5
done
if [ "$ok" != 1 ]; then
  say "zynthian.service did NOT become active"
  journalctl -u zynthian.service -n 40 --no-pager | sed 's/^/  /'
  exit 1
fi
say "zynthian.service active"
say "zynseq journal lines from the last 60s:"
lines=$(journalctl -u zynthian.service --since "60 seconds ago" --no-pager 2>/dev/null |
  grep -iE 'zynseq|traceback' | tail -25)
if [ -n "$lines" ]; then printf '%s\n' "$lines" | sed 's/^/  /'; else say "  (none)"; fi

rm -f "$BIN_NEW" "$SHIM_NEW" "$UNIT_NEW" "$DROPIN_NEW"
say "done"
EOF
} | zrun_script
