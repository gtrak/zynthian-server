#!/usr/bin/env bash
# Type-check (strict + exactOptionalPropertyTypes) and bundle the Effect UI
# frontend: web/main.ts -> public/app.js, web/audio-worklet.ts -> public/audio-worklet.js.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

TSC="node_modules/.bin/tsc"
ESBUILD="node_modules/.bin/esbuild"
if [ ! -x "$TSC" ] || [ ! -x "$ESBUILD" ]; then
	echo "frontend dependencies missing — run: npm install" >&2
	exit 1
fi

"$TSC" -p web/tsconfig.json
rm -f public/app.js public/audio-worklet.js public/seq.js public/vnc.js
"$ESBUILD" web/main.ts --bundle --format=esm --target=es2022 --outfile=public/app.js --log-level=warning
"$ESBUILD" web/audio-worklet.ts --bundle --format=esm --target=es2022 --outfile=public/audio-worklet.js --log-level=warning
echo "  web built: $(ls -lh public/app.js public/audio-worklet.js | awk '{print $9" ("$5")"}' | tr '\n' ' ')"
