#!/usr/bin/env bash
# Build the GPL addon daemon (addons/zynthian-bridge, cargo-zigbuild, aarch64),
# ship it to the box and upsert its systemd unit.  Idempotent: a second run
# with nothing changed restarts nothing.
#
# The bridge owns the JACK client `zynseq`.  Until issue 03 patches
# zynthian-ui/zynlibs/zynseq/zynseq.py, the native UI registers a client of the
# same name itself, so the bridge must NOT run alongside zynthian.service.
# This script therefore refuses to (re)start the bridge while zynthian.service
# is active and exits 3 with the maintenance-window recipe; it never restarts
# zynthian itself.  See docs/DEPLOYMENT.md.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TARGET="aarch64-unknown-linux-gnu.2.28"
ADDON_DIR="$REPO_DIR/addons/zynthian-bridge"
BIN="$ADDON_DIR/target/aarch64-unknown-linux-gnu/release/zynthian-bridge"
# The engine's JACK client name is `zynseq` and the box's zynthian-webui server
# expects the RPC socket at this path.
LIB_DIR="/zynthian/zynthian-ui/zynlibs/zynseq/build"

echo "== upsert-zynseq-bridge (${ZUSER}@${ZHOST})"
if [ ! -f "$REPO_DIR/vendor/aarch64-linux-gnu/libzynseq.so" ]; then
	echo "  vendor/aarch64-linux-gnu/libzynseq.so missing — run 'bash ops/fetch-vendor-libs.sh' first" >&2
	exit 1
fi

echo "  building ($TARGET)…"
build_log=$(mktemp)
if ! ( cd "$ADDON_DIR" && cargo zigbuild --release --target "$TARGET" ) >"$build_log" 2>&1; then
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

# --- binary + systemd unit (upsert; restart only if something changed) ------
scp -q -o BatchMode=yes -P "$ZPORT" "$BIN" \
	"${ZUSER}@${ZHOST}:/usr/local/bin/zynthian-bridge.new"

{
	zremote_prelude
	cat <<EOF
UNIT=/etc/systemd/system/zynthian-bridge.service
NEW="\$(sha256sum /usr/local/bin/zynthian-bridge.new | cut -d' ' -f1)"
OLD="\$( [ -f /usr/local/bin/zynthian-bridge ] && sha256sum /usr/local/bin/zynthian-bridge | cut -d' ' -f1 || echo none)"
if [ "\$NEW" != "\$OLD" ]; then
  install -m 755 /usr/local/bin/zynthian-bridge.new /usr/local/bin/zynthian-bridge
  rm -f /usr/local/bin/zynthian-bridge.new
  say "installed binary"
  CHANGES=\$((CHANGES + 1))
fi

cat > "\$UNIT.new" <<UNITEOF
[Unit]
Description=Zynthian Bridge (zynseq engine host + Unix-socket RPC)
After=jack2.service
BindsTo=jack2.service
Before=zynthian.service

[Service]
ExecStart=/usr/local/bin/zynthian-bridge
Environment=LD_LIBRARY_PATH=${LIB_DIR}
RuntimeDirectory=zynthian-bridge
RuntimeDirectoryMode=0755
WorkingDirectory=/
Restart=always
RestartSec=1

[Install]
WantedBy=multi-user.target
UNITEOF
if ! cmp -s "\$UNIT.new" "\$UNIT" 2>/dev/null; then
  mv "\$UNIT.new" "\$UNIT"
  say "updated \$UNIT"
  CHANGES=\$((CHANGES + 1))
else
  rm -f "\$UNIT.new"
fi
systemctl enable zynthian-bridge.service >/dev/null 2>&1 || true

# A stopped bridge also counts as a change: the unit was just (re)installed.
if [ "\$CHANGES" -eq 0 ] && ! systemctl is-active --quiet zynthian-bridge.service; then
  CHANGES=1
fi
if [ "\$CHANGES" -eq 0 ]; then
  say "no change (zynseq-bridge untouched, service active)"
  exit 0
fi

if systemctl is-active --quiet zynthian.service; then
  say "NOT starting zynthian-bridge: zynthian.service is active and would register"
  say "a second JACK client 'zynseq'.  Maintenance window:"
  say "  systemctl stop zynthian.service; bash ops/upsert-zynseq-bridge.sh"
  say "  ... test ...; systemctl stop zynthian-bridge; systemctl disable zynthian-bridge"
  say "  systemctl start zynthian.service"
  exit 3
fi

systemctl daemon-reload
systemctl restart zynthian-bridge.service
sleep 1
if systemctl is-active --quiet zynthian-bridge.service; then
  say "service active — RPC socket /run/zynthian-bridge/seq.sock"
  journalctl -u zynthian-bridge -n 5 --no-pager | sed 's/^/  /'
else
  say "service FAILED"
  journalctl -u zynthian-bridge -n 30 --no-pager
  exit 1
fi
EOF
} | zrun_script
