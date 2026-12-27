#!/usr/bin/env bash
# Canonical clean-clone verification: typecheck, full test suite,
# build, then the one-command Anvil demo (accept + dispute/resolve,
# exact balance asserts). No LLM key, no mainnet. Any failure exits
# non-zero; success prints SIC_VERIFY_PASS as the last line.
set -euo pipefail
cd "$(dirname "$0")/.."
npm run typecheck
npm test
npm run build
npm run demo
echo "SIC_VERIFY_PASS"
