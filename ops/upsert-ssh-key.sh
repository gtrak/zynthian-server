#!/usr/bin/env bash
# Idempotently authorise this machine's ssh public key on the zynthian box,
# so later ops scripts can use plain `ssh` instead of the password hop.
# Uses the password (ZPASS) for the very first run.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

pubkey=""
for f in "$HOME/.ssh/id_ed25519.pub" "$HOME/.ssh/id_rsa.pub" "$HOME/.ssh/id_ecdsa.pub"; do
	[ -f "$f" ] && pubkey="$(cat "$f")" && break
done
if [ -z "$pubkey" ]; then
	echo "no ssh public key found in ~/.ssh — generating ed25519 one"
	ssh-keygen -t ed25519 -N '' -f "$HOME/.ssh/id_ed25519" -C "$(whoami)@$(hostname)"
	pubkey="$(cat "$HOME/.ssh/id_ed25519.pub")"
fi

echo "== upsert-ssh-key (${ZUSER}@${ZHOST})"
if zhave_key; then
	echo "  already authorised — nothing to do"
	exit 0
fi

{
	zremote_prelude
	cat <<EOF
install -d -m 700 /root/.ssh
touch /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
if grep -qF '${pubkey}' /root/.ssh/authorized_keys; then
  say "key already present in /root/.ssh/authorized_keys"
else
  printf '%s\n' '${pubkey}' >> /root/.ssh/authorized_keys
  say "appended key to /root/.ssh/authorized_keys"
fi
EOF
} | zrun_password

if zhave_key; then
	echo "  [ok] key auth works — later scripts use plain ssh"
else
	echo "  [FAILED] key auth still not working"
	exit 1
fi
