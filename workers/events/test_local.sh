#!/usr/bin/env bash
# Local test of the event-log Worker (wrangler dev = workerd + local SQLite D1). Nothing is deployed.
# Usage: bash workers/events/test_local.sh   -> prints PASS/FAIL per case, writes ../../outputs/events_worker_test.json
set -u
cd "$(dirname "$0")"
export WRANGLER_HIDE_BANNER=true
rm -rf .wrangler/state
timeout 120 npx --yes wrangler d1 execute pawpitch-events --local --file schema.sql >/dev/null 2>&1 || { echo "schema FAIL"; exit 1; }
PORT=8787
timeout 300 npx --yes wrangler dev --local --port $PORT --test-scheduled >/tmp/pp_events_dev.log 2>&1 &
DEV=$!
for i in $(seq 1 60); do curl -s -o /dev/null http://127.0.0.1:$PORT/ && break; sleep 1; done
B=http://127.0.0.1:$PORT; O="Origin: http://127.0.0.1:8787"; J="content-type: application/json"
NOW=$(( $(date +%s) / 60 * 60 ))
pass=0; fail=0; out="["
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "PASS $1"; pass=$((pass+1)); else echo "FAIL $1 (expected $2, got $3)"; fail=$((fail+1)); fi
  out="$out{\"case\":\"$1\",\"expected\":\"$2\",\"got\":\"$3\"},"
}
code() { curl -s -o /dev/null -w "%{http_code}" "$@"; }

check "foreign origin rejected" 403 $(code -X POST $B/e -H "Origin: https://evil.example" -H "$J" -d '[]')
EV="[{\"v\":1,\"type\":\"coach_run\",\"cid\":\"abcd2345\",\"ts\":$NOW,\"risk_band\":\"high\",\"n_suggestions\":2,\"n_photos\":4},
     {\"v\":1,\"type\":\"card_share\",\"cid\":\"abcd2345\",\"ts\":$NOW,\"layout\":\"B\",\"cover\":\"suggested\",\"copy\":\"slot_v0\",\"size\":\"portrait\",\"channel\":\"native\"}]"
check "valid events stored" '{"stored":2}' "$(curl -s -X POST $B/e -H "$O" -H "$J" -d "$EV")"
check "extra field (name) dropped" '{"stored":0}' "$(curl -s -X POST $B/e -H "$O" -H "$J" -d "[{\"v\":1,\"type\":\"coach_run\",\"cid\":\"abcd2345\",\"ts\":$NOW,\"name\":\"Milo\"}]")"
check "client link_open ignored" '{"stored":0}' "$(curl -s -X POST $B/e -H "$O" -H "$J" -d "[{\"v\":1,\"type\":\"link_open\",\"cid\":\"abcd2345\",\"ts\":$NOW}]")"
check "oversized batch rejected" 400 $(code -X POST $B/e -H "$O" -H "$J" -d "[$(printf '{"v":1},%.0s' $(seq 1 21))1]")
check "open redirect blocked" 400 $(code -X POST $B/c -H "$O" -H "$J" -d '{"cid":"abcd2345","target":"https://evil.example/x"}')
check "campaign registered" 201 $(code -X POST $B/c -H "$O" -H "$J" -d '{"cid":"abcd2345","target":"https://www.petfinder.my/pet/demo"}')
check "short link redirects" "302 https://www.petfinder.my/pet/demo" "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' $B/r/abcd2345/B-s)"
check "unknown campaign 404" 404 $(code $B/r/zzzz2345/B-s)
curl -s "$B/__scheduled?cron=17+*+*+*+*" >/dev/null; sleep 1
ARMS=$(curl -s $B/arms -H "$O")
check "posterior updated (1 share, opened)" '{"high":{"B|suggested":{"a":2,"b":1,"shares":1}}}' "$ARMS"
ROWS=$(timeout 60 npx --yes wrangler d1 execute pawpitch-events --local --json --command "SELECT type, COUNT(*) n FROM events GROUP BY type" 2>/dev/null | tr -d '\n ' )
echo "stored rows: $ROWS"
kill $DEV 2>/dev/null; sleep 1; taskkill //F //T //PID $DEV >/dev/null 2>&1
echo "${out%,}]" > ../../outputs/events_worker_test.json
echo "pass=$pass fail=$fail"
