#!/bin/bash
# Agent definition: OpenAI Codex CLI (subscription auth via $CODEX_HOME/auth.json)
# Sourced by launch-agent-common.sh
#
# Uses ChatGPT subscription credentials (auth_mode="chatgpt" in auth.json) with
# cli_auth_credentials_store="file" — never API keys. Codex auto-refreshes
# auth.json in place, so the file must stay writable by a single writer.
#
# Session transcripts live at $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl
# (or .jsonl.zst on newer builds) and carry cumulative token_count events, read
# by CodexSessionReader and lib/lsl/token/codex-token-rows.mjs.

AGENT_NAME="codex"
AGENT_DISPLAY_NAME="Codex CLI"
AGENT_COMMAND="codex"
AGENT_SESSION_PREFIX="codex"
AGENT_SESSION_VAR="CODEX_SESSION_ID"
AGENT_TRANSCRIPT_FMT="codex"
# Codex writes structured rollout JSONL(.zst) files natively, so pipe-pane
# terminal scraping is unnecessary.
AGENT_ENABLE_PIPE_CAPTURE=false
AGENT_REQUIRES_COMMANDS="codex"
AGENT_INSTALL_COMMAND="curl -fsSL https://chatgpt.com/codex/install.sh | sh"

agent_check_requirements() {
  if ! command -v codex &>/dev/null; then
    _agent_log "Error: codex CLI is not installed or not in PATH"
    _agent_log "       Install it with: $AGENT_INSTALL_COMMAND"
    return 1
  fi
  _agent_log "✅ codex CLI detected ($(codex --version 2>/dev/null || echo 'unknown'))"
  node "$CODING_REPO/lib/agents/agent-versions.mjs" check codex 2>&1 | while IFS= read -r l; do _agent_log "$l"; done
}

agent_pre_launch() {
  _coding_wiring pre-launch codex

  local codex_home="${CODEX_HOME:-$HOME/.codex}"
  if [ -f "$codex_home/auth.json" ]; then
    local auth_mode
    auth_mode="$(node -e "try{const a=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));console.log(a.auth_mode||'')}catch{}" "$codex_home/auth.json" 2>/dev/null || echo "")"
    if [ "$auth_mode" = "chatgpt" ]; then
      _agent_log "✅ codex subscription auth present ($codex_home/auth.json, auth_mode=chatgpt)"
    elif [ -n "$auth_mode" ]; then
      _agent_log "⚠️  codex auth.json has auth_mode='$auth_mode' (expected 'chatgpt' for subscription login)"
    fi
  else
    _agent_log "⚠️  codex auth.json not found at $codex_home/auth.json — run 'codex login' (or 'codex login --device-auth') once to seed subscription credentials"
  fi

  validate_agent_connectivity "$AGENT_NAME" || true
}
