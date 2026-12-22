#!/usr/bin/env bash
# Live test: runs Arbiter inside a real SillyTavern, driven by a headless browser, against a scripted
# stand-in model (mock-llm.mjs). drive.cjs plays three turns and checks the prompts, the stored turn data,
# the automatic regeneration, swiping, reloading and deleting.
#
#   ST_DIR=/path/to/SillyTavern bash dev/live-test/run.sh
#
# Needs a SillyTavern checkout with its packages installed (npm ci), and Playwright with Chromium
# (npm i -g playwright && npx playwright install chromium). Your own SillyTavern settings and chats are
# not touched: the test runs SillyTavern with its own config file and data folder in a temp directory.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
EXT="$(cd "$HERE/../.." && pwd)"
: "${ST_DIR:?Set ST_DIR to a SillyTavern checkout with its packages installed}"
PORT="${ST_PORT:-8123}"
export MOCK_PORT="${MOCK_PORT:-5005}"
WORK="$(mktemp -d)"
export MOCK_LOG="$WORK/mock-log.jsonl"
export ARBITER_LIVE_OUT="$WORK/out"
CONFIG="$WORK/config.yaml"
DATA="$WORK/data"
st_args=(--port "$PORT" --browserLaunchEnabled false --configPath "$CONFIG" --dataRoot "$DATA")

wait_for_url() {
  for _ in $(seq 1 180); do
    curl -s -o /dev/null "$1" && return 0
    sleep 1
  done
  echo "Timed out waiting for $1" >&2
  return 1
}

echo "Work folder: $WORK"
echo "First start, to create the config file and the default user..."
(cd "$ST_DIR" && exec node server.js "${st_args[@]}") > "$WORK/st-first-run.log" 2>&1 &
first=$!
wait_for_url "http://127.0.0.1:$PORT/" || { kill $first; exit 1; }
for _ in $(seq 1 30); do [ -f "$DATA/default-user/settings.json" ] && break; sleep 1; done
kill $first 2>/dev/null; wait $first 2>/dev/null

SETTINGS="$DATA/default-user/settings.json" CONFIG="$CONFIG" node - <<'EOF'
const fs = require('fs');
const file = process.env.SETTINGS;
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
s.firstRun = false;
s.username = 'Wren';
s.main_api = 'openai';
s.power_user = { ...(s.power_user || {}), auto_connect: true, tag_import_setting: 3 };
s.oai_settings = {
  ...(s.oai_settings || {}),
  chat_completion_source: 'custom',
  custom_url: `http://127.0.0.1:${process.env.MOCK_PORT}/v1`,
  custom_model: 'mock-model',
  stream_openai: true,
};
fs.writeFileSync(file, JSON.stringify(s, null, 4));
const cfg = fs.readFileSync(process.env.CONFIG, 'utf8').replace(/^enableDownloadableTokenizers: true/m, 'enableDownloadableTokenizers: false');
fs.writeFileSync(process.env.CONFIG, cfg);
EOF

mkdir -p "$DATA/default-user/extensions"
(cd "$EXT" && tar --exclude=.git --exclude=node_modules -cf - .) | (mkdir -p "$DATA/default-user/extensions/arbiter" && cd "$DATA/default-user/extensions/arbiter" && tar -xf -)

node "$HERE/mock-llm.mjs" > "$WORK/mock.log" 2>&1 &
mock=$!
(cd "$ST_DIR" && exec node server.js "${st_args[@]}") > "$WORK/st.log" 2>&1 &
st=$!
trap 'kill $mock $st 2>/dev/null; wait $mock $st 2>/dev/null' EXIT
wait_for_url "http://127.0.0.1:$PORT/" || exit 1

ST_URL="http://127.0.0.1:$PORT/" node "$HERE/drive.cjs"
code=$?
echo "Logs, the saved chat and screenshots: $WORK"
exit $code
