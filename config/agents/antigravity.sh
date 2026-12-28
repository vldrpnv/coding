#!/bin/bash
# Agent definition: Google Antigravity CLI (`agy`)
# Sourced by launch-agent-common.sh
#
# Uses Google account subscription OAuth (stored in the OS keyring on macOS/
# Linux/Windows; in headless Linux/containers use AGY_ADC_AUTH=true with gcloud
# application-default credentials or a persistent keyring) — never GEMINI_API_KEY.
#
# Session transcripts live at:
#   ~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl
# (and ~/.gemini/antigravity/brain/... when shared with the Antigravity App).
# Each PLANNER_RESPONSE record carries model, input_tokens, cache_read_tokens,
# and output_tokens, read by AntigravitySessionReader and
# lib/lsl/token/antigravity-token-rows.mjs.

AGENT_NAME="antigravity"
AGENT_DISPLAY_NAME="Antigravity CLI"
AGENT_COMMAND="agy"
AGENT_SESSION_PREFIX="antigravity"
AGENT_SESSION_VAR="ANTIGRAVITY_SESSION_ID"
AGENT_TRANSCRIPT_FMT="antigravity"
# Antigravity writes structured transcript.jsonl files natively, so pipe-pane
# terminal scraping is unnecessary.
AGENT_ENABLE_PIPE_CAPTURE=false
AGENT_REQUIRES_COMMANDS="agy"
AGENT_INSTALL_COMMAND="curl -fsSL https://antigravity.google/cli/install.sh | bash"

agent_check_requirements() {
  if ! command -v agy &>/dev/null; then
    _agent_log "Error: agy (Antigravity CLI) is not installed or not in PATH"
    _agent_log "       Install it with: $AGENT_INSTALL_COMMAND"
    return 1
  fi
  local ver
  if ! ver="$(agy --version 2>&1)"; then
    _agent_log "Error: agy binary at $(command -v agy) failed to execute ($ver)"
    _agent_log "       Reinstall with: $AGENT_INSTALL_COMMAND"
    return 1
  fi
  _agent_log "✅ agy CLI detected ($ver)"
  node "$CODING_REPO/lib/agents/agent-versions.mjs" check antigravity agy 2>&1 | while IFS= read -r l; do _agent_log "$l"; done
}

agent_pre_launch() {
  _coding_wiring pre-launch antigravity

  if [ "${AGY_ADC_AUTH:-}" = "true" ]; then
    _agent_log "✅ antigravity using ADC subscription/workspace auth (AGY_ADC_AUTH=true)"
  else
    _agent_log "ℹ️  antigravity uses OS keyring OAuth (run 'agy' once interactively to sign in; in headless containers use AGY_ADC_AUTH=true)"
  fi

  validate_agent_connectivity "$AGENT_NAME" || true
}
