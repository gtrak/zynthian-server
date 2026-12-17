#!/usr/bin/env bash
# Type-check (strict + exactOptionalPropertyTypes) and bundle the Effect UI
# frontend: web/main.ts -> public/app.js, web/audio-worklet.ts ->
# public/audio-worklet.js and the service worker web/sw.ts -> public/sw.js.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

TSC="node_modules/.bin/tsc"
ESBUILD="node_modules/.bin/esbuild"
if [ ! -x "$TSC" ] || [ ! -x "$ESBUILD" ]; then
	echo "frontend dependencies missing — run: npm install" >&2
	exit 1
fi

"$TSC" -p web/tsconfig.json
rm -f public/app.js public/audio-worklet.js public/sw.js public/seq.js public/vnc.js
"$ESBUILD" web/main.ts --bundle --format=esm --target=es2022 --outfile=public/app.js --log-level=warning
"$ESBUILD" web/audio-worklet.ts --bundle --format=esm --target=es2022 --outfile=public/audio-worklet.js --log-level=warning

# Service-worker cache version: a hash of the built assets (plus the icon
# manifest) so a new build always gets a fresh cache name. Hex only, which
# keeps the esbuild `--define` quoting trivially safe.
BUILD_HASH=$(
	{
		cat public/app.js public/audio-worklet.js public/style.css public/manifest.webmanifest
		cat public/icons/icon-192.png public/icons/icon-512.png
	} | sha256sum | cut -c1-12
)
"$ESBUILD" web/sw.ts --bundle --format=esm --target=es2022 --outfile=public/sw.js \
	--define:__WEBUI_BUILD__="\"$BUILD_HASH\"" --log-level=warning

echo "  web built: $(ls -lh public/app.js public/audio-worklet.js public/sw.js | awk '{print $9" ("$5")"}' | tr '\n' ' ')(build $BUILD_HASH)"
