#!/usr/bin/env bash
# Runs The Voice tests against the Firebase emulators (nothing touches the real database).
#   ./run.sh            all of them
#   JOBS=1 ./run.sh     one file at a time (default: 3 at once, each with its own database)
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
# Longest first, so the files spread evenly over the parallel runs
[ ${#TESTS[@]} -gt 0 ] || TESTS=(e2e-transitions.cjs e2e.cjs e2e-changes.cjs e2e-rotate.cjs e2e-slides.cjs e2e-finale.cjs e2e-testdata.cjs e2e-feud.cjs e2e-audio.cjs e2e-walkon.cjs e2e-details.cjs e2e-viewas.cjs rules.test.mjs feud-rules.test.mjs)
JOBS=${JOBS:-3}
[ "$JOBS" -le ${#TESTS[@]} ] || JOBS=${#TESTS[@]}
TOTAL=${#TESTS[@]}
RUN_START=$SECONDS

# Each parallel run gets its own emulators on its own ports (run 1: database 8080, accounts 9099; run 2: 8090, 9109; ...)
fs_port() { echo $((8080 + ($1 - 1) * 10)); }
auth_port() { echo $((9099 + ($1 - 1) * 10)); }
for w in $(seq 1 "$JOBS"); do
  for port in $(fs_port $w) $(auth_port $w); do
    if curl -s -o /dev/null "http://127.0.0.1:$port"; then echo "Port $port is busy: an emulator from another run is still going. Close it and try again."; exit 1; fi
  done
done
TMP=$(mktemp -d)
EMUS=""
trap 'kill $SERVER 2>/dev/null; for p in $EMUS; do kill -INT $p 2>/dev/null; done; for p in $EMUS; do wait $p 2>/dev/null; done; rm -rf "$WEB" "$TMP" firebase-w*.json' EXIT
echo "▶ Starting $JOBS test databases…"
for w in $(seq 1 "$JOBS"); do
  o=$(( (w - 1) * 10 ))
  cat > "firebase-w$w.json" <<JSON
{"firestore":{"rules":"firestore.rules"},"emulators":{"firestore":{"port":$((8080 + o)),"host":"127.0.0.1","websocketPort":$((9150 + o))},"auth":{"port":$((9099 + o)),"host":"127.0.0.1"},"hub":{"port":$((4400 + o)),"host":"127.0.0.1"},"logging":{"port":$((4500 + o)),"host":"127.0.0.1"},"ui":{"enabled":false}}}
JSON
  npx firebase emulators:start --config "firebase-w$w.json" --only firestore,auth --project demo-voice >"$TMP/emu-$w.log" 2>&1 &
  EMUS="$EMUS $!"
done
for w in $(seq 1 "$JOBS"); do
  for i in $(seq 1 120); do
    curl -s -o /dev/null "http://127.0.0.1:$(fs_port $w)" && curl -s -o /dev/null "http://127.0.0.1:$(auth_port $w)" && break
    if [ "$i" -eq 120 ]; then echo "Test database $w didn't start:"; tail -20 "$TMP/emu-$w.log"; exit 1; fi
    sleep 1
  done
done
echo "▶ Running $TOTAL file(s), $JOBS at a time (started $(date +%-I:%M:%S))"

# A queue of files: each run takes the next one (mv is atomic, so two runs never take the same file)
mkdir "$TMP/queue" "$TMP/taken" "$TMP/done"
n=0
for t in "${TESTS[@]}"; do n=$((n + 1)); echo "$t" > "$TMP/queue/$(printf %03d $n)"; done

worker() {
  set +e
  local w=$1 fsp aup f t T0 code ok
  fsp=$(fs_port $w); aup=$(auth_port $w)
  while :; do
    f=$(ls "$TMP/queue" 2>/dev/null | head -1)
    [ -n "$f" ] || break
    mv "$TMP/queue/$f" "$TMP/taken/$f" 2>/dev/null || continue
    t=$(cat "$TMP/taken/$f"); T0=$SECONDS
    echo "▶ $t started"
    # Empty this run's database and accounts (the pages use the site's project id, the rules tests demo-voice)
    for proj in bradywebsite-fdb45 demo-voice; do
      curl -s -o /dev/null -X DELETE "http://127.0.0.1:$fsp/emulator/v1/projects/$proj/databases/(default)/documents"
      curl -s -o /dev/null -X DELETE "http://127.0.0.1:$aup/emulator/v1/projects/$proj/accounts"
    done
    FS_PORT=$fsp AUTH_PORT=$aup FIRESTORE_EMULATOR_HOST=127.0.0.1:$fsp FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:$aup GCLOUD_PROJECT=demo-voice \
      node "$t" >"$TMP/$t.log" 2>&1
    code=$?
    if [ $code -eq 0 ] && ! grep -q '^FAIL' "$TMP/$t.log"; then ok=1; else ok=0; fi
    echo $ok > "$TMP/done/$t"
    # Print this file's results in one go, so files running side by side don't mix their lines
    {
      grep -E '^(PASS|FAIL)|passed|failed|PAGEERROR|^Error' "$TMP/$t.log"
      [ $ok -eq 1 ] || { echo "--- end of $t's output:"; tail -15 "$TMP/$t.log"; }
      echo "  ↳ $t $([ $ok -eq 1 ] && echo passed || echo FAILED) in $((SECONDS - T0))s ($(ls "$TMP/done" | wc -l | tr -d ' ')/$TOTAL done)"
    } > "$TMP/$t.out"
    cat "$TMP/$t.out"
  done
}
PIDS=""
for w in $(seq 1 "$JOBS"); do worker $w & PIDS="$PIDS $!"; done
for p in $PIDS; do wait $p; done

echo
echo "▶ Finished $TOTAL file(s) in $(( (SECONDS - RUN_START) / 60 ))m $(( (SECONDS - RUN_START) % 60 ))s"
FAILED=""
for t in "${TESTS[@]}"; do [ "$(cat "$TMP/done/$t" 2>/dev/null)" = 1 ] || FAILED="$FAILED $t"; done
if [ -z "$FAILED" ]; then echo "All passed."; else echo "Failed:$FAILED"; exit 1; fi
