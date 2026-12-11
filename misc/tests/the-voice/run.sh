#!/usr/bin/env bash
# Runs The Voice tests against the Firebase emulators (nothing touches the real database).
#   ./run.sh            all of them
#   ./run.sh e2e.cjs    just one (rules.test.mjs, e2e.cjs, e2e-rotate.cjs, e2e-transitions.cjs, e2e-finale.cjs, e2e-testdata.cjs, e2e-viewas.cjs, e2e-walkon.cjs, e2e-details.cjs, e2e-changes.cjs, e2e-audio.cjs, e2e-slides.cjs, feud-rules.test.mjs, e2e-feud.cjs)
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
[ ${#TESTS[@]} -gt 0 ] || TESTS=(rules.test.mjs e2e.cjs e2e-rotate.cjs e2e-transitions.cjs e2e-finale.cjs e2e-testdata.cjs e2e-viewas.cjs e2e-walkon.cjs e2e-details.cjs e2e-changes.cjs e2e-audio.cjs e2e-slides.cjs feud-rules.test.mjs e2e-feud.cjs)
FAILED=()

# One set of emulators for the whole run (starting them takes ~20s); each test starts on an empty database
for port in 8080 9099; do
  if curl -s -o /dev/null "http://127.0.0.1:$port"; then echo "Port $port is busy: an emulator from another run is still going. Close it and try again."; exit 1; fi
done
echo "▶ Starting the test database…"
EMU_LOG=$(mktemp)
npx firebase emulators:start --only firestore,auth --project demo-voice >"$EMU_LOG" 2>&1 &
EMU=$!
trap 'kill $SERVER 2>/dev/null; kill -INT $EMU 2>/dev/null; wait $EMU 2>/dev/null; rm -rf "$WEB" "$EMU_LOG"' EXIT
for i in $(seq 1 90); do
  curl -s -o /dev/null http://127.0.0.1:8080 && curl -s -o /dev/null http://127.0.0.1:9099 && break
  kill -0 $EMU 2>/dev/null || { echo "The emulators didn't start:"; tail -20 "$EMU_LOG"; exit 1; }
  sleep 1
done
export FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 GCLOUD_PROJECT=demo-voice

n=0; RUN_START=$SECONDS
for t in "${TESTS[@]}"; do
  n=$((n + 1)); T0=$SECONDS
  echo "▶ [$n/${#TESTS[@]}] $t (started $(date +%-I:%M:%S))"
  # Empty the database and accounts. The pages use the site's real project id (in the emulator), the rules tests demo-voice
  for proj in bradywebsite-fdb45 demo-voice; do
    curl -s -o /dev/null -X DELETE "http://127.0.0.1:8080/emulator/v1/projects/$proj/databases/(default)/documents"
    curl -s -o /dev/null -X DELETE "http://127.0.0.1:9099/emulator/v1/projects/$proj/accounts"
  done
  LOG=$(mktemp)
  # Results show up as they happen, not only when the file is done
  set +e
  node "$t" 2>&1 | tee "$LOG" | grep --line-buffered -E '^(PASS|FAIL)|passed|failed|PAGEERROR|^Error'
  code=${PIPESTATUS[0]}
  set -e
  if [ "$code" -eq 0 ] && ! grep -q '^FAIL' "$LOG"; then ok=1; else ok=0; fi
  echo "  ↳ $t took $((SECONDS - T0))s"
  [ $ok -eq 1 ] || { FAILED+=("$t"); tail -20 "$LOG"; }
  rm -f "$LOG"
done
echo
echo "▶ Finished ${#TESTS[@]} file(s) in $(( (SECONDS - RUN_START) / 60 ))m $(( (SECONDS - RUN_START) % 60 ))s"
if [ ${#FAILED[@]} -eq 0 ]; then echo "All passed."; else echo "Failed: ${FAILED[*]}"; exit 1; fi
