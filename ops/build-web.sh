#!/usr/bin/env bash
# Type-check + emit the TypeScript frontend (web/*.ts -> public/*.js).
# Strict mode; fails the build on any type error so nothing stale is served.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
if command -v tsc >/dev/null 2>&1; then
	tsc -p web/tsconfig.json
elif [ -x node_modules/.bin/tsc ]; then
	node_modules/.bin/tsc -p web/tsconfig.json
else
	echo "tsc not found — run: npm install (or use npx tsc)" >&2
	exit 1
fi
echo "  web built: $(ls public/*.js | tr '\n' ' ')"
