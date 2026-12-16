#!/usr/bin/env bash
# Idempotently upsert the soundcard + JACKD options on the zynthian box.
#
# WHY: the box is a Pi 4 with the onboard headphone jack, but its envars
# claimed SOUNDCARD_NAME="V5 ADAC" (a HifiBerry DAC that is not fitted) and
# ran jackd at -p 128.  The bcm2835 headphone PCM rejects period sizes 128
# and 256 ("cannot set period size to 128 frames for playback"), so jackd
# crash-looped, and with it went zynthian-ui, audio and MIDI routing.
#
# zynthian's own 'RBPi Headphones' soundcard preset is exactly
#   -P 70 -s -d alsa -d hw:Headphones -r 48000 -p 480 -n 3 -o 2 -X raw
# (see zynthian-webconf/lib/audio_config_handler.py).  We upsert that same
# value so the box matches what the webconf "Audio" page would write.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

echo "== upsert-audio (${ZUSER}@${ZHOST})"
zrun_script <<'EOF'
set -euo pipefail
ENVARS=/zynthian/config/zynthian_envars.sh
UNIT=/etc/systemd/system/jack2.service

SC_NAME='RBPi Headphones'
SC_CONFIG='dtparam=audio=on\naudio_pwm_mode=2'
SC_MIXER='Headphone'
JACKD_OPTIONS='-P 70 -s -d alsa -d hw:Headphones -r 48000 -p 480 -n 3 -o 2 -X raw'

backup_once "$ENVARS"
upsert_export "$ENVARS" SOUNDCARD_NAME "$SC_NAME"
upsert_export "$ENVARS" SOUNDCARD_CONFIG "$SC_CONFIG"
upsert_export "$ENVARS" SOUNDCARD_MIXER "$SC_MIXER"
upsert_export "$ENVARS" JACKD_OPTIONS "$JACKD_OPTIONS"

backup_once "$UNIT"
upsert_line "$UNIT" '^ExecStart=' "ExecStart=/usr/bin/jackd ${JACKD_OPTIONS}"
# the preset is playback-only; make sure the rawmidi driver (-X raw) is kept
# and that jackd restarts on failure.
upsert_line "$UNIT" '^Restart=' 'Restart=always'

reload_if_changed jack2.service restart
sleep 3
if systemctl is-active --quiet jack2.service; then
  say "jack2 active"
else
  say "jack2 FAILED to start:"
  journalctl -u jack2.service -n 15 --no-pager | sed 's/^/    /'
  exit 1
fi
jack_lsp 2>/dev/null | sed 's/^/    port: /' | head -8
EOF
