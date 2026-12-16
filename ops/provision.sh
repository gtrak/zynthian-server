#!/usr/bin/env bash
# Bring a fresh zynthian box to the state this repo expects.
# Every step is an idempotent upsert; safe to re-run at any time.
set -euo pipefail
OPS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "### provisioning ${ZUSER:-root}@${ZHOST:-zynthian.local}"
bash "$OPS_DIR/upsert-ssh-key.sh"
bash "$OPS_DIR/upsert-audio.sh"

echo
echo "### checking"
bash "$OPS_DIR/check.sh"
