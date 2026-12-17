# shellcheck shell=bash
# Shared helpers for the zynthian-ui ops scripts.
#
#   source ops/lib.sh
#   zrun <<'EOF' ... remote bash ... EOF
#
# `zrun` feeds the script body on stdin to `bash -s` on the box.  It prefers
# plain `ssh` (key auth) and silently falls back to the password hop
# (ops/zssh.py) until ops/upsert-ssh-key.sh has run.

OPS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$OPS_DIR")"

export ZHOST="${ZHOST:-zynthian.local}"
export ZUSER="${ZUSER:-root}"
export ZPORT="${ZPORT:-22}"
export ZPASS="${ZPASS:-}"  # only for password bootstrap; leave empty when ssh keys are installed

_SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=8 -p "$ZPORT")

# True when the box accepts our key (no password needed).  Cached, and
# stdin is closed so the probe never eats a script being piped to zrun.
_ZHAVE_KEY=""
zhave_key() {
	if [ -z "$_ZHAVE_KEY" ]; then
		if ssh "${_SSH_OPTS[@]}" -o BatchMode=yes -o NumberOfPasswordPrompts=0 \
			"${ZUSER}@${ZHOST}" true </dev/null >/dev/null 2>&1; then
			_ZHAVE_KEY=1
		else
			_ZHAVE_KEY=0
		fi
	fi
	[ "$_ZHAVE_KEY" = 1 ]
}

# Run a command, optionally bounded by ZRUN_TIMEOUT seconds (for long remote
# scripts or a possibly wedged box).  Unset/empty keeps the historical
# unbounded behaviour.
_zrun_bounded() {
	if [ -n "${ZRUN_TIMEOUT:-}" ]; then
		timeout "$ZRUN_TIMEOUT" "$@"
	else
		"$@"
	fi
}

# Run the script on stdin on the box.  Exit status is the remote one.
zrun() {
	if zhave_key; then
		_zrun_bounded ssh "${_SSH_OPTS[@]}" -o BatchMode=yes "${ZUSER}@${ZHOST}" 'bash -s'
	else
		_zrun_bounded python3 "${OPS_DIR}/zssh.py" bash -s
	fi
}

# Always use the password hop (bootstrap / key install).
zrun_password() {
	_zrun_bounded python3 "${OPS_DIR}/zssh.py" bash -s
}

# ---------------------------------------------------------------------------
# The remote prelude.  Every upsert script starts by prepending this, so the
# functions below exist on the BOX (they run there, not here).

zremote_prelude() {
	cat "${OPS_DIR}/remote/lib.sh"
}

# Run a remote script with the prelude in front of it:
#   zrun_script <<'EOF'
#   upsert_export /etc/foo ENV_KEY "value"
#   EOF
zrun_script() {
	{ zremote_prelude; cat; } | zrun
	rc=$?
	printf '\n' >&2
	if [ "$rc" -eq 0 ]; then
		printf '  [ok]\n' >&2
	else
		printf '  [FAILED rc=%s]\n' "$rc" >&2
	fi
	return "$rc"
}
