#!/usr/bin/env bash
# Copy the aarch64 shared libraries we link against out of the box into
# vendor/aarch64-linux-gnu (link-time only; the Pi resolves the real ones).
#
# libjack  - linked dynamically by the MIT main crate (LGPL, fine to ship).
# libzynseq - linked only by the GPL addon addons/zynthian-bridge.  It is GPL
#            upstream code and is NOT redistributed here: this is a link-time
#            copy from the box, git-ignored, never committed.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

LIBDIR="$REPO_DIR/vendor/aarch64-linux-gnu"
mkdir -p "$LIBDIR"

fetch() { # remote-path local-name
	local remote="$1" name="$2"
	ssh "${_SSH_OPTS[@]}" -o BatchMode=yes "${ZUSER}@${ZHOST}" "cat $remote" >"$LIBDIR/$name"
	echo "  $name  $(du -h "$LIBDIR/$name" | cut -f1)"
}

# libjack.so.0 -> linkable libjack.so (the SONAME inside is libjack.so.0, so
# the built binary depends on libjack.so.0 at runtime, as it should).
fetch /usr/lib/aarch64-linux-gnu/libjack.so.0 libjack.so.0
ln -sf libjack.so.0 "$LIBDIR/libjack.so"

# libzynseq.so (GPL, Zynthian's sequencer engine) for the addon's link only;
# the SONAME is libzynseq.so, so the copy keeps its own name.
fetch /zynthian/zynthian-ui/zynlibs/zynseq/build/libzynseq.so libzynseq.so
