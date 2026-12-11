#!/usr/bin/env bash
# Runs The Voice tests against the Firebase emulators (nothing touches the real database).
#   ./run.sh            all of them
#   ./run.sh e2e.cjs    just one (rules.test.mjs, e2e.cjs, e2e-rotate.cjs, e2e-legacy.cjs, e2e-screen.cjs, e2e-transitions.cjs, e2e-finale.cjs, e2e-music.cjs, e2e-testdata.cjs, e2e-viewas.cjs, e2e-walkon.cjs, e2e-details.cjs, e2e-changes.cjs, feud-rules.test.mjs, e2e-feud.cjs)
# Screenshots go in ./shots. Needs Node, Python 3, Java (for the Firestore emulator) and Playwright with Chromium.
set -euo pipefail
cd "$(dirname "$0")"
[ -d node_modules ] || npm install --no-audit --no-fund

# Serve the site the way GitHub Pages does: http://127.0.0.1:5055/brady-website/...
WEB=$(mktemp -d)
ln -s "$(cd ../../.. && pwd)" "$WEB/brady-website"
python3 -m http.server 5055 --bind 127.0.0.1 --directory "$WEB" >/dev/null 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rm -rf "$WEB"' EXIT
sleep 1

# The emulator only reads a rules file inside this folder, so use a fresh copy of the real one
cp ../../firestore.rules firestore.rules

TESTS=("$@")
[ ${#TESTS[@]} -gt 0 ] || TESTS=(rules.test.mjs e2e.cjs e2e-rotate.cjs e2e-legacy.cjs e2e-screen.cjs e2e-transitions.cjs e2e-finale.cjs e2e-music.cjs e2e-testdata.cjs e2e-viewas.cjs e2e-walkon.cjs e2e-details.cjs e2e-changes.cjs feud-rules.test.mjs e2e-feud.cjs)
FAILED=()
for t in "${TESTS[@]}"; do
  echo "=== $t"
  # Each test gets fresh emulators, so they don't trip over each other's accounts
  LOG=$(mktemp)
  if npx firebase emulators:exec --only firestore,auth --project demo-voice "node $t" >"$LOG" 2>&1 \
      && ! grep -q '^FAIL' "$LOG"; then ok=1; else ok=0; fi
  grep -E '^(PASS|FAIL)|passed|failed|PAGEERROR|^Error' "$LOG" || true
  [ $ok -eq 1 ] || { FAILED+=("$t"); tail -20 "$LOG"; }
  rm -f "$LOG"
done
echo
if [ ${#FAILED[@]} -eq 0 ]; then echo "All passed."; else echo "Failed: ${FAILED[*]}"; exit 1; fi
