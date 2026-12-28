#!/usr/bin/env bash
# Stop unless a packaged app carries a complete ad-hoc signature that lets it start.
# electron-builder can skip signing without failing, so the unsigned package scripts
# run this on the finished bundle.
# Usage: bash scripts/verify-mac-adhoc-seal.sh <arm64|x64>
set -euo pipefail

case "${1:-}" in
  arm64) APP="dist/mac-arm64/GogChat.app" ;;
  x64) APP="dist/mac/GogChat.app" ;;
  *)
    echo "Usage: $0 <arm64|x64>" >&2
    exit 2
    ;;
esac

fail() {
  echo "${APP} $1" >&2
  exit 1
}

codesign --verify --deep --strict "${APP}" || fail "is not sealed."

SIGNATURE="$(codesign --display --verbose=2 "${APP}" 2>&1)"
grep -q '^Signature=adhoc$' <<<"${SIGNATURE}" || fail "is signed, but not ad hoc."
if grep -q '^CodeDirectory .*flags=.*runtime' <<<"${SIGNATURE}"; then
  fail "has hardened runtime. Ad-hoc frameworks share no team ID, so it would die at launch."
fi

echo "Ad-hoc seal verified: ${APP}"
