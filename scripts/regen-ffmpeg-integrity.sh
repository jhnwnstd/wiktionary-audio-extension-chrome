#!/usr/bin/env bash
# Recompute SHA-256 hashes of the vendored FFmpeg core and rewrite
# tests/fixtures/ffmpeg-integrity.json. Run this after replacing the
# files in src/vendor/ffmpeg/core/ with a new vendor drop.
# Usage: bash scripts/regen-ffmpeg-integrity.sh [core-version]
set -euo pipefail

cd "$(dirname "$0")/.."

FIXTURE="tests/fixtures/ffmpeg-integrity.json"
if [ $# -ge 1 ]; then
  CORE_VERSION="$1"
else
  CORE_VERSION=$(node -p "require('./${FIXTURE}').coreVersion || ''")
fi

JS_HASH=$(sha256sum src/vendor/ffmpeg/core/ffmpeg-core.js | awk '{print $1}')
WASM_HASH=$(sha256sum src/vendor/ffmpeg/core/ffmpeg-core.wasm | awk '{print $1}')

cat > "${FIXTURE}" <<EOF
{
  "comment": "SHA-256 hashes of the vendored FFmpeg core. Verified by tests/unit/test.mjs and .github/workflows/ci.yml. Update via scripts/regen-ffmpeg-integrity.sh [core-version] after vendoring a new core.",
  "coreVersion": "${CORE_VERSION}",
  "algorithm": "sha256",
  "files": {
    "src/vendor/ffmpeg/core/ffmpeg-core.js": "${JS_HASH}",
    "src/vendor/ffmpeg/core/ffmpeg-core.wasm": "${WASM_HASH}"
  }
}
EOF

echo "Updated ${FIXTURE} (coreVersion=${CORE_VERSION:-unset})"
echo "  ffmpeg-core.js   ${JS_HASH}"
echo "  ffmpeg-core.wasm ${WASM_HASH}"
