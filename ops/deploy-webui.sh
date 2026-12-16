#!/usr/bin/env bash
# Build the Rust binary here (cargo-zigbuild, aarch64) and ship it + the static
# SPA to the zynthian box, upserting the systemd unit.  Idempotent.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TARGET="aarch64-unknown-linux-gnu.2.28"
BIN="target/aarch64-unknown-linux-gnu/release/zynthian-webui"
PORT="${WEBUI_PORT:-8088}"
# must match ops/upsert-vnc.sh (RFB truncates passwords to 8 chars)
VNC_PASS="${VNC_PASS:-}"
if [ -z "$VNC_PASS" ]; then
	echo "set VNC_PASS (max 8 chars; never commit it)" >&2
	exit 1
fi

echo "== deploy-webui (${ZUSER}@${ZHOST})"
if [ ! -d vendor/aarch64-linux-gnu ]; then
	echo "  vendor libs missing — run ops/fetch-vendor-libs.sh first" >&2
	exit 1
fi

echo "  building frontend (tsc strict)…"
bash "$REPO_DIR/ops/build-web.sh"

echo "  building ($TARGET)…"
( cd "$REPO_DIR" && cargo zigbuild --release --target "$TARGET" 2>&1 |
	grep -vE "not a recognized feature" | grep -E "^(error|warning: unused)" -A 5 || true )
[ -x "$REPO_DIR/$BIN" ] || { echo "build failed" >&2; exit 1; }
echo "  built $(du -h "$REPO_DIR/$BIN" | cut -f1)"

# --- binary + static files -------------------------------------------------
ssh "${_SSH_OPTS[@]}" -o BatchMode=yes "${ZUSER}@${ZHOST}" \
	'mkdir -p /opt/zynthian-webui/public /usr/local/bin'
scp -q -o BatchMode=yes -P "$ZPORT" "$REPO_DIR/$BIN" "${ZUSER}@${ZHOST}:/usr/local/bin/zynthian-webui.new"
tar -C "$REPO_DIR/public" -czf - . |
	ssh "${_SSH_OPTS[@]}" -o BatchMode=yes "${ZUSER}@${ZHOST}" \
		'tar -C /opt/zynthian-webui/public -xzf -'

# --- systemd unit (upsert; restart only if it changed) --------------------
{
	zremote_prelude
	cat <<EOF
UNIT=/etc/systemd/system/zynthian-webui.service
NEW="\$(sha256sum /usr/local/bin/zynthian-webui.new | cut -d' ' -f1)"
OLD="\$( [ -f /usr/local/bin/zynthian-webui ] && sha256sum /usr/local/bin/zynthian-webui | cut -d' ' -f1 || echo none)"
if [ "\$NEW" != "\$OLD" ]; then
  install -m 755 /usr/local/bin/zynthian-webui.new /usr/local/bin/zynthian-webui
  rm -f /usr/local/bin/zynthian-webui.new
  say "installed binary"
  CHANGES=\$((CHANGES + 1))
fi

cat > "\$UNIT.new" <<UNITEOF
[Unit]
Description=Zynthian Web UI (canvas instrument, MIDI bridge, VNC)
After=jack2.service
BindsTo=jack2.service

[Service]
ExecStart=/usr/local/bin/zynthian-webui
Environment=WEBUI_ADDR=0.0.0.0:${PORT}
Environment=VNC_PASS=${VNC_PASS}
WorkingDirectory=/opt/zynthian-webui
Restart=always
RestartSec=2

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
systemctl enable zynthian-webui.service >/dev/null 2>&1 || true

if [ "\$CHANGES" -eq 0 ]; then
  systemctl is-active --quiet zynthian-webui.service || CHANGES=1
fi
reload_if_changed zynthian-webui.service restart
sleep 1
systemctl is-active --quiet zynthian-webui.service &&
  say "service active on :${PORT}" ||
  { say "service FAILED"; journalctl -u zynthian-webui -n 20 --no-pager; exit 1; }
EOF
} | zrun_script
