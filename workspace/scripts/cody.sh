#!/bin/bash
# Cody — Coding Agent Pipeline
# 
# Quick build (bypass planning):
#   ./cody.sh "task" [workdir]
#
# Full pipeline (use orchestrate.mjs directly):
#   node .cody/scripts/orchestrate.mjs plan --task "desc" --project /path
#   node .cody/scripts/orchestrate.mjs review --project /path
#   node .cody/scripts/orchestrate.mjs approve --decision approve --project /path
#   node .cody/scripts/orchestrate.mjs build --project /path
#   node .cody/scripts/orchestrate.mjs verify --project /path

CODEX_BIN="/home/node/.openclaw/workspace/.tools/node_modules/.bin/codex"
WORKDIR="${2:-/home/node/.openclaw/workspace}"
PIPELINE_CONFIG="/home/node/.openclaw/workspace/.cody/config/pipeline.json"

CODEX_MODEL="$({
  node -e 'const fs=require("fs"); const path=process.argv[1]; const fallback="gpt-5.4"; try { const parsed=JSON.parse(fs.readFileSync(path, "utf8")); process.stdout.write(parsed?.codex?.buildModel || fallback); } catch { process.stdout.write(fallback); }' "$PIPELINE_CONFIG"
} 2>/dev/null)"

CODEX_MODEL="${CODEX_MODEL:-gpt-5.4}"

unset OPENAI_API_KEY

exec "$CODEX_BIN" exec \
  --full-auto \
  -c "model=\"$CODEX_MODEL\"" \
  --cd "$WORKDIR" \
  "$1" 2>&1
