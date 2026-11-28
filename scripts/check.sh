#!/usr/bin/env bash
# Local sanity checks - run before committing:  ./scripts/check.sh
set -Eeuo pipefail
cd "$(dirname "$0")/.."
fail=0
for f in install.sh firewall.sh push.sh scripts/check.sh; do
  bash -n "$f" && echo "  bash ok   $f" || { echo "  BASH FAIL $f"; fail=1; }
done
for f in bin/udp-connlimit bin/udp-usage; do
  python3 -m py_compile "$f" && echo "  python ok $f" || { echo "  PY FAIL   $f"; fail=1; }
done
rm -rf bin/__pycache__
for f in systemd/*; do
  grep -q '^\[' "$f" && echo "  unit ok   $f" || { echo "  UNIT FAIL $f"; fail=1; }
done
bash install.sh --help >/dev/null && echo "  help ok   install.sh --help" || { echo "  HELP FAIL"; fail=1; }
if bash install.sh >/dev/null 2>&1; then
  echo "  GUARD FAIL: installer ran with no portal/token"; fail=1
else
  echo "  guard ok  installer refuses to run without a portal"
fi
[ $fail -eq 0 ] && echo "all checks passed" || { echo "checks failed"; exit 1; }
