# zynthian-server — web instrument UI for a headless Zynthian box
#
# Ops recipes talk to ${ZHOST:-zynthian.local} over ssh (see docs/DEPLOYMENT.md).

set shell := ["bash", "-euo", "pipefail", "-c"]

# Full idempotent provision of the box (ssh key, audio/jackd, vnc, driver) + report
provision:
	bash ops/upsert-ssh-key.sh
	bash ops/upsert-audio.sh
	bash ops/upsert-vnc.sh
	bash ops/upsert-ctrldev.sh
	bash ops/check.sh

# Build the Rust server for aarch64 and ship binary + SPA + systemd unit
deploy:
	bash ops/deploy-webui.sh

# Read-only health report of the box
check:
	bash ops/check.sh

# Upserts (each is idempotent and safe to re-run)
upsert-ssh-key:
	bash ops/upsert-ssh-key.sh

upsert-audio:
	bash ops/upsert-audio.sh

upsert-vnc:
	bash ops/upsert-vnc.sh

upsert-ctrldev:
	bash ops/upsert-ctrldev.sh

# Copy the box's aarch64 libjack into vendor/ for cross-linking
vendor:
	bash ops/fetch-vendor-libs.sh

# Build the aarch64 binary here (no Pi build)
build:
	cargo zigbuild --release --target aarch64-unknown-linux-gnu.2.28

# Grab a PNG of the zynthian UI over VNC
snap:
	python3 ops/vncsnap.py /tmp/zynthian-screen.png

# Restart the zynthian UI (it does not start until jackd is up)
restart-ui:
	ssh ${ZUSER:-root}@${ZHOST:-zynthian.local} 'systemctl restart zynthian.service'

# Apply the Zynthian XRUN callback guard + ZynAddSubFX pty drain (idempotent;
# --restart activates, --revert restores both target files from backups)
xrun-guard:
	bash ops/upsert-zynthian-xrun-guard.sh

# Bounded emergency/maintenance recovery in the safe order + verification
recover:
	bash ops/recover-box.sh

# Read-only recovery status report (exit 0 only if healthy)
recover-status:
	bash ops/recover-box.sh --status

# Hardware-independent integration suite against a fresh Docker simulator
integration-sim:
	bash ops/integration/run.sh sim

# Safe integration suite against the live box (restores baseline state)
integration-live:
	bash ops/integration/run.sh live

# Alias for the default simulator target
integration: integration-sim
