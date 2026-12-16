#!/usr/bin/env bash
# Idempotently upsert the VNC setup on the zynthian box so that a browser
# client can connect.
#
# WHY: the box ships two competing VNC servers.
#   * vncserver-x11-serviced.service (RealVNC, service mode) wins the race
#     for :5900 and only offers RealVNC's proprietary security types 5/13,
#     which noVNC and any standard RFB client cannot authenticate with.
#   * vncserver0.service (x11vnc, zynthian's own unit) wants :5900 too and
#     fails, so novnc0.service (6080 -> 5900) has nothing to talk to.
# We keep zynthian's x11vnc path: standard RFB auth (type 2), which the
# built-in browser viewer in this repo speaks.
#
# VNC password: set $VNC_PASS in the environment (required; never commit
# it).  RFB only ever uses the first 8 characters, so longer passwords
# silently truncate - we refuse those instead of surprising you.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

VNC_PASS="${VNC_PASS:-}"
if [ -z "$VNC_PASS" ]; then
	echo "set VNC_PASS (max 8 chars; never commit it)" >&2
	exit 1
fi
if [ "${#VNC_PASS}" -gt 8 ]; then
	echo "VNC_PASS must be <= 8 chars (RFB truncates) - got ${#VNC_PASS}" >&2
	exit 1
fi

echo "== upsert-vnc (${ZUSER}@${ZHOST})"
# The remote script is a quoted heredoc (so its own $vars stay remote); the
# password is injected as a shell-quoted assignment in front of it.
{
	printf 'VNC_PASS=%q\n' "$VNC_PASS"
	cat <<'EOF'
set -euo pipefail
PASSFILE=/root/.vnc/passwd
MARKER=/root/.vnc/.zynthian-ui-vnc-hash
REALVNC=vncserver-x11-serviced.service
WAYVNC=wayvnc.service
WAYVNCCTL=wayvnc-control.service
X11VNC=vncserver0.service
NOVNC=novnc0.service

# --- 1. password file (standard VNC auth, readable by x11vnc + noVNC) ----
want=$(printf '%s' "$VNC_PASS" | sha256sum | cut -d' ' -f1)
if [ ! -f "$MARKER" ] || [ "$(cat "$MARKER" 2>/dev/null)" != "$want" ]; then
  install -d -m 700 /root/.vnc
  x11vnc -storepasswd "$VNC_PASS" "$PASSFILE" >/dev/null
  chmod 600 "$PASSFILE"
  printf '%s\n' "$want" >"$MARKER"
  say "wrote VNC password file"
  CHANGES=$((CHANGES + 1))
  PW_CHANGED=1
else
  PW_CHANGED=0
fi

# --- 2. RealVNC must not own :5900 ----------------------------------------
if systemctl is-enabled --quiet "$REALVNC" 2>/dev/null ||
   systemctl is-active --quiet "$REALVNC" 2>/dev/null; then
  systemctl disable --now "$REALVNC" >/dev/null 2>&1 || true
  say "stopped+disabled RealVNC ($REALVNC)"
  CHANGES=$((CHANGES + 1))
fi
if [ "$(systemctl is-enabled "$REALVNC" 2>/dev/null || true)" != "masked" ]; then
  systemctl mask "$REALVNC" >/dev/null 2>&1 || true
  say "masked $REALVNC (keeps it off :5900 across reboots)"
  CHANGES=$((CHANGES + 1))
fi

# --- 2b. wayvnc (Wayland VNC) must not own :5900 either -------------------
# On this X11 box zynthian still enables wayvnc; when the UI restarts it comes
# back, binds :5900 and x11vnc dies with "could not obtain listening port".
for u in "$WAYVNC" "$WAYVNCCTL"; do
  if systemctl is-enabled --quiet "$u" 2>/dev/null ||
     systemctl is-active --quiet "$u" 2>/dev/null; then
    systemctl disable --now "$u" >/dev/null 2>&1 || true
    say "stopped+disabled $u"
    CHANGES=$((CHANGES + 1))
  fi
  if [ "$(systemctl is-enabled "$u" 2>/dev/null || true)" != "masked" ]; then
    systemctl mask "$u" >/dev/null 2>&1 || true
    say "masked $u"
    CHANGES=$((CHANGES + 1))
  fi
done

# --- 3. x11vnc on :5900 ---------------------------------------------------
systemctl enable "$X11VNC" >/dev/null 2>&1 || true
# x11vnc reads the password file once at startup, so a changed password
# means a restart even if :5900 is already listening.
if [ "$PW_CHANGED" = 1 ] || ! ss -tln 2>/dev/null | grep -q ':5900 '; then
  systemctl restart "$X11VNC"
  sleep 2
  say "started $X11VNC (x11vnc on 5900)"
  CHANGES=$((CHANGES + 1))
fi

# --- 4. zynthian's noVNC web viewer (6080 -> 5900) ------------------------
systemctl enable "$NOVNC" >/dev/null 2>&1 || true
if ! systemctl is-active --quiet "$NOVNC"; then
  systemctl restart "$NOVNC"
  sleep 1
  say "started $NOVNC (noVNC web viewer on 6080)"
  CHANGES=$((CHANGES + 1))
fi

if [ "$CHANGES" -eq 0 ]; then
  say "no change"
fi

# --- 5. verify the RFB handshake is browser-compatible -------------------
python3 - <<'PY'
import socket, sys
try:
    s = socket.create_connection(("127.0.0.1", 5900), timeout=8)
    ver = s.recv(12).decode(errors="replace").strip()
    s.sendall(b"RFB 003.008\n")
    n = s.recv(1)[0]
    types = list(s.recv(n))
    s.close()
    print(f"  rfb   : {ver} security types {types}")
    if 2 not in types:
        print("  FAILED: standard VNC auth (type 2) not offered")
        sys.exit(1)
except Exception as e:
    print(f"  FAILED: {e}")
    sys.exit(1)
PY
EOF
} | zrun_script
