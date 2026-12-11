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
# Stop the test databases: ask nicely, give them 10s, then close whatever still holds their ports
# (on GitHub they ignore the request, and waiting forever kept the run going after the results)
stop_all() {
  set +e
  kill $SERVER 2>/dev/null
  for p in $EMUS; do kill -INT $p 2>/dev/null; done
  for i in $(seq 1 20); do
    alive=0; for p in $EMUS; do kill -0 $p 2>/dev/null && alive=1; done
    [ $alive = 1 ] || break; sleep 0.5
  done
  for w in $(seq 1 "$JOBS"); do
    o=$(( (w - 1) * 10 ))
    for port in $((8080 + o)) $((9099 + o)) $((9150 + o)) $((4400 + o)) $((4500 + o)); do
      lsof -ti tcp:$port -sTCP:LISTEN 2>/dev/null | xargs kill -9 2>/dev/null
    done
  done
  for p in $EMUS; do kill -9 $p 2>/dev/null; done
  rm -rf "$WEB" "$TMP" firebase-w*.json
}
trap stop_all EXIT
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
echo "▶ Running $TOTAL file(s), $JOBS at a time (started $(date +%-I:%M:%S))   . passed  F failed  E page error"

# A queue of files: each run takes the next one (mv is atomic, so two runs never take the same file)
mkdir "$TMP/queue" "$TMP/taken" "$TMP/done"
# Every file's full output, each line with the seconds since that file started (to see where the time goes)
rm -rf logs; mkdir logs
n=0
for t in "${TESTS[@]}"; do n=$((n + 1)); echo "$t" > "$TMP/queue/$(printf %03d $n)"; done

# Colours only when printing to a terminal (a pasted copy stays plain text)
# In a terminal: coloured dots as each check finishes. Elsewhere (GitHub shows a line only once it ends): a line per file.
if [ -t 1 ]; then G=$'\033[32m'; R=$'\033[31m'; Y=$'\033[33m'; N=$'\033[0m'; DOTS=1; else G=; R=; Y=; N=; DOTS=0; fi

worker() {
  set +e
  local w=$1 fsp aup f t T0 code ok
  fsp=$(fs_port $w); aup=$(auth_port $w)
  while :; do
    f=$(ls "$TMP/queue" 2>/dev/null | head -1)
    [ -n "$f" ] || break
    mv "$TMP/queue/$f" "$TMP/taken/$f" 2>/dev/null || continue
    t=$(cat "$TMP/taken/$f"); T0=$SECONDS
    # Empty this run's database and accounts (the pages use the site's project id, the rules tests demo-voice)
    for proj in bradywebsite-fdb45 demo-voice; do
      curl -s -o /dev/null -X DELETE "http://127.0.0.1:$fsp/emulator/v1/projects/$proj/databases/(default)/documents"
      curl -s -o /dev/null -X DELETE "http://127.0.0.1:$aup/emulator/v1/projects/$proj/accounts"
    done
    # One character per check as it happens: . passed, F failed, E error on the page
    FS_PORT=$fsp AUTH_PORT=$aup FIRESTORE_EMULATOR_HOST=127.0.0.1:$fsp FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:$aup GCLOUD_PROJECT=demo-voice \
      node "$t" 2>&1 | tee "$TMP/$t.log" | awk -v dots=$DOTS -v g="$G" -v r="$R" -v y="$Y" -v n="$N" -v out="logs/$t.log" '
        BEGIN { srand(); start = srand() }
        { srand(); printf "%4ds  %s\n", srand() - start, $0 > out }
        !dots { next }
        /^PASS/ { printf "%s.%s", g, n; fflush() }
        /^FAIL/ { printf "%sF%s", r, n; fflush() }
        /^PAGEERROR/ { printf "%sE%s", y, n; fflush() }'
    code=${PIPESTATUS[0]}
    if [ $code -eq 0 ] && ! grep -q '^FAIL' "$TMP/$t.log"; then ok=1; else ok=0; fi
    # A crash with no FAIL line still shows as a failure
    [ $code -eq 0 ] || grep -q '^FAIL' "$TMP/$t.log" || [ $DOTS = 0 ] || printf "%sF%s" "$R" "$N"
    echo "$ok $((SECONDS - T0)) $(grep -c '^PASS' "$TMP/$t.log") $(grep -c '^FAIL' "$TMP/$t.log") $code" > "$TMP/done/$t"
    [ $DOTS = 1 ] || echo "  $([ $ok = 1 ] && echo ✓ || echo ✗) $t ($((SECONDS - T0))s, $(ls "$TMP/done" | wc -l | tr -d ' ')/$TOTAL done)"
  done
}
PIDS=""
for w in $(seq 1 "$JOBS"); do worker $w & PIDS="$PIDS $!"; done
for p in $PIDS; do wait $p; done

echo; echo
echo "Finished $TOTAL file(s) in $(( (SECONDS - RUN_START) / 60 ))m $(( (SECONDS - RUN_START) % 60 ))s"
FAILED=""
for t in "${TESTS[@]}"; do
  read ok secs np nf code 2>/dev/null < "$TMP/done/$t" || { ok=0 secs=? np=0 nf=0 code=?; }
  if [ "$ok" = 1 ]; then printf "  %s✓%s %-22s %3s passed  %4ss\n" "$G" "$N" "$t" "$np" "$secs"
  else printf "  %s✗%s %-22s %3s passed, %s failed  %4ss\n" "$R" "$N" "$t" "$np" "$nf" "$secs"; FAILED="$FAILED $t"; fi
done
# Details only for what went wrong
for t in "${TESTS[@]}"; do
  read ok secs np nf code 2>/dev/null < "$TMP/done/$t" || { ok=0; code=?; }
  errs=$(grep -E '^(FAIL|PAGEERROR)' "$TMP/$t.log" 2>/dev/null || true)
  [ "$ok" = 1 ] && [ -z "$errs" ] && continue
  echo; echo "── $t"
  [ -z "$errs" ] || echo "$errs"
  # It stopped early: show where
  if [ "$code" != 0 ] && [ "$ok" != 1 ]; then echo "  (stopped with exit code $code; last lines:)"; tail -8 "$TMP/$t.log" 2>/dev/null | grep -vE '^(PASS|CONSOLE)' | sed 's/^/  /'; fi
done
echo
if [ -z "$FAILED" ]; then echo "${G}All passed.${N}"; else echo "${R}Failed:${N}$FAILED"; exit 1; fi
