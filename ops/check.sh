#!/usr/bin/env bash
# Read-only health check of the zynthian box.  Prints a compact report and
# exits non-zero if something essential is down.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

if zhave_key; then
	echo "auth: ssh key"
else
	echo "auth: password hop (run ops/upsert-ssh-key.sh to install the key)"
fi

zrun <<'EOF'
HEALTH_FAIL=0
fail() {
  HEALTH_FAIL=$((HEALTH_FAIL + 1))
  printf '  FAIL: %s\n' "$*"
}
echo "--- identity"
printf '  model : %s\n' "$(tr -d '\0' </proc/device-tree/model 2>/dev/null)"
printf '  os    : %s\n' "$(. /etc/os-release; echo "$PRETTY_NAME")"
printf '  ui    : %s %s\n' \
  "$(git -C /zynthian/zynthian-ui describe --tags 2>/dev/null)" \
  "$(git -C /zynthian/zynthian-ui rev-parse --abbrev-ref HEAD 2>/dev/null)"
echo "--- audio (jack)"
printf '  jack2 : %s\n' "$(systemctl is-active jack2.service)"
grep -m1 '^ExecStart=' /etc/systemd/system/jack2.service | sed 's/^/  exec  : /'
jack_ports=$(timeout 5 jack_lsp 2>/dev/null)
if [ -n "$jack_ports" ]; then
  printf '%s\n' "$jack_ports" | sed 's/^/  port  : /' | head -12
else
  printf '  port  : (jack_lsp unavailable or timed out)\n'
fi
echo "--- midi (alsa seq)"
aplaymidi -l 2>/dev/null | sed 's/^/  /' | head -12
printf '  a2jmidid: %s\n' "$(systemctl is-active a2jmidid 2>/dev/null || echo n/a)"
echo "--- zynthian ui"
ps -eo pid,etime,args | grep -E '[z]ynthian_ui|[z]ynthian\.sh' | sed 's/^/  /' | head -5
printf '  zynthian.service: %s\n' "$(systemctl is-active zynthian.service 2>/dev/null || echo n/a)"
autoc=/zynthian/zynthian-ui/zynautoconnect/zynthian_autoconnect.py
if grep -q '^# >>> webui-xrun-guard: begin >>>$' "$autoc" 2>/dev/null &&
  grep -q '^# <<< webui-xrun-guard <<<$' "$autoc" 2>/dev/null; then
  printf '  xrun guard: installed\n'
else
  printf '  xrun guard: absent (run ops/upsert-zynthian-xrun-guard.sh)\n'
fi
zengine=/zynthian/zynthian-ui/zyngine/zynthian_engine_zynaddsubfx.py
if grep -qE '^[[:space:]]*# >>> webui-zynaddsubfx-pty-drain: begin >>>$' "$zengine" 2>/dev/null &&
  grep -qE '^[[:space:]]*# <<< webui-zynaddsubfx-pty-drain <<<$' "$zengine" 2>/dev/null; then
  printf '  pty drain: installed\n'
else
  printf '  pty drain: absent (run ops/upsert-zynthian-xrun-guard.sh)\n'
fi
echo "--- zynthian-webui"
printf '  service: %s\n' "$(systemctl is-active zynthian-webui.service 2>/dev/null || echo n/a)"
printf '  ctrldev: %s\n' "$(ls /zynthian/zynthian-ui/zyngine/ctrldev_user/zynthian_ctrldev_webui.py 2>/dev/null >/dev/null && echo installed || echo missing)"
if [ -f /tmp/zynthian-webui/state.json ]; then
  python3 - <<'PY2' 2>/dev/null | sed 's/^/  /'
import json
d = json.load(open("/tmp/zynthian-webui/state.json"))
print("decks  :", [(c["id"], c["title"], "ch", c["midi_chan"]) for c in d.get("chains", []) if c["id"] != 0] or "none")
PY2
fi
echo "--- zynseq bridge + shim (issue 02/03)"
bridge_state=$(systemctl is-active zynthian-bridge.service 2>/dev/null || echo n/a)
printf '  bridge : %s\n' "$bridge_state"
[ "$bridge_state" = active ] || fail "zynthian-bridge.service is $bridge_state"
if [ -S /run/zynthian-bridge/seq.sock ]; then
  printf '  socket : present (/run/zynthian-bridge/seq.sock)\n'
else
  printf '  socket : missing (/run/zynthian-bridge/seq.sock)\n'
  fail "bridge socket /run/zynthian-bridge/seq.sock missing"
fi
if [ "$bridge_state" = active ]; then
  # Bound jack_lsp: a wedged jackd makes it hang forever (see box-ops).
  if timeout 3 jack_lsp 2>/dev/null | grep -q '^zynseq:'; then
    printf '  jack   : zynseq client present\n'
  else
    printf '  jack   : zynseq client missing (or jack_lsp timed out)\n'
    fail "jack_lsp did not list a zynseq: client owned by the bridge"
  fi
fi
zseq_py=/zynthian/zynthian-ui/zynlibs/zynseq/zynseq.py
if grep -q '# webui-zynseq-shim: begin' "$zseq_py" 2>/dev/null; then
  printf '  shim   : zynseq.py patched\n'
else
  printf '  shim   : zynseq.py NOT patched\n'
  fail "zynseq.py has no webui-zynseq-shim marker"
fi
if [ -f /zynthian/zynthian-ui/zynlibs/zynseq/zynseq_remote.py ]; then
  printf '  module : zynseq_remote.py installed\n'
else
  printf '  module : zynseq_remote.py MISSING\n'
  fail "zynseq_remote.py not installed"
fi
echo "--- tls"
printf '  https: %s\n' "$(ss -tln 2>/dev/null | grep -q ':8443 ' && echo listening || echo down)"
echo "--- listeners"
ss -tlnp 2>/dev/null | awk 'NR==1 || /LISTEN/ {print "  " $0}' | head -12
if [ "$HEALTH_FAIL" -ne 0 ]; then
  echo "check: FAIL ($HEALTH_FAIL problem(s))"
  exit 1
fi
echo "check: OK"
EOF
