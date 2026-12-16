#!/usr/bin/env bash
# Install the `webui` Zynthian control-device driver (ctrldev_user) on the box.
#
# It is the RPC surface into Zynthian's live state (chains, presets, effects,
# mixer), driven by SysEx from the Rust server.  Zynthian picks it up from
# zyngine/ctrldev_user/ on start; we restart the UI only if the file changed.
#
# The source lives in the GPL addon dir (addons/zynthian-bridge/); only the
# driver file is installed, not the rest of the crate.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

DRIVER="$REPO_DIR/addons/zynthian-bridge/zynthian_ctrldev_webui.py"
REMOTE_DIR=/zynthian/zynthian-ui/zyngine/ctrldev_user
REMOTE_FILE="$REMOTE_DIR/zynthian_ctrldev_webui.py"
[ -f "$DRIVER" ] || { echo "missing $DRIVER" >&2; exit 1; }
python3 -m py_compile "$DRIVER" || { echo "driver has a syntax error" >&2; exit 1; }

NEW_SHA=$(sha256sum "$DRIVER" | cut -d' ' -f1)
OLD_SHA=$(ssh "${_SSH_OPTS[@]}" -o BatchMode=yes "${ZUSER}@${ZHOST}" \
	"sha256sum $REMOTE_FILE 2>/dev/null | cut -d' ' -f1 || true")

echo "== upsert-ctrldev (${ZUSER}@${ZHOST})"
if [ "$NEW_SHA" = "$OLD_SHA" ]; then
	echo "  driver up to date"
	{
		zremote_prelude
		echo 'journalctl -u zynthian.service -n 200 --no-pager | grep -iE "WEBUI|ctrldev_webui" | tail -4 | sed "s/^/    /"'
	} | zrun
	exit 0
fi

ssh "${_SSH_OPTS[@]}" -o BatchMode=yes "${ZUSER}@${ZHOST}" "mkdir -p $REMOTE_DIR /tmp/zynthian-webui"
ssh "${_SSH_OPTS[@]}" -o BatchMode=yes "${ZUSER}@${ZHOST}" "cat > $REMOTE_FILE" <"$DRIVER"

echo "  driver changed — restarting the zynthian UI to load it"
{
	zremote_prelude
	cat <<'EOF'
systemctl restart zynthian.service
sleep 10
say "zynthian.service: $(systemctl is-active zynthian.service)"
journalctl -u zynthian.service -n 200 --no-pager | grep -iE "WEBUI|ctrldev_webui|ctrldev driver" | tail -8 | sed 's/^/    /'
EOF
} | zrun
