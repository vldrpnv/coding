/**
 * lib/lsl/token/antigravity-token-rows.mjs
 *
 * Pure extraction layer turning a Google Antigravity CLI (`agy`) transcript
 * (`<app_data_dir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`)
 * into `TokenUsageRow`-shaped objects for `token_usage`.
 *
 * Verified schema (Antigravity CLI docs + live transcript.jsonl):
 *   PLANNER_RESPONSE records carry per-step `model`, `input_tokens`,
 *   `cache_read_tokens`, `output_tokens`, `step_index`, and `created_at`.
 *   Google's headless docs confirm `total_tokens == input_tokens + output_tokens`
 *   with `cache_read_tokens <= input_tokens`, so `input_tokens` INCLUDES cache
 *   reads (OpenAI wire semantics). We store fresh input only, with cache_read_tokens
 *   additive and `total_tokens = fresh + output`.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { ADAPTER_USER_HASH_ANTIGRAVITY } from './token-db.mjs';

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function str(v) {
  return typeof v === 'string' ? v : '';
}

function readOwnedFile(transcriptPath) {
  let st;
  try {
    st = fs.statSync(transcriptPath);
  } catch (err) {
    process.stderr.write(`[token-adapter-antigravity] stat failed: ${transcriptPath}: ${err.message}\n`);
    return null;
  }
  if (typeof process.getuid === 'function' && typeof st.uid === 'number' && st.uid !== process.getuid()) {
    process.stderr.write(`[token-adapter-antigravity] skipping non-owned ${transcriptPath} (uid=${st.uid})\n`);
    return null;
  }
  try {
    return fs.readFileSync(transcriptPath, 'utf8');
  } catch (err) {
    process.stderr.write(`[token-adapter-antigravity] read failed: ${transcriptPath}: ${err.message}\n`);
    return null;
  }
}

function deriveConversationId(transcriptPath) {
  const parts = path.resolve(transcriptPath).split(path.sep);
  const idx = parts.lastIndexOf('brain');
  if (idx >= 0 && parts[idx + 1]) return parts[idx + 1];
  return path.basename(transcriptPath, '.jsonl');
}

/**
 * Parse an Antigravity `transcript.jsonl` into per-step token rows.
 *
 * @param {string} transcriptPath
 * @param {object} [opts]
 * @param {string} [opts.project]
 * @param {number} [opts.sinceMs]
 * @param {number} [opts.untilMs]
 * @param {string} [opts.text]  preloaded JSONL text (tests)
 * @returns {Array<object>}
 */
export function buildAntigravityTokenRows(transcriptPath, opts = {}) {
  const raw = opts.text !== undefined ? opts.text : readOwnedFile(transcriptPath);
  if (raw == null) return [];

  const convId = deriveConversationId(transcriptPath);
  const rows = [];

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    if (!evt || typeof evt !== 'object') continue;
    if (evt.type !== 'PLANNER_RESPONSE') continue;

    const ts = str(evt.created_at) || new Date().toISOString();
    const tsEpoch = Date.parse(ts);
    if (opts.sinceMs && Number.isFinite(tsEpoch) && tsEpoch < opts.sinceMs) continue;
    if (opts.untilMs && Number.isFinite(tsEpoch) && tsEpoch > opts.untilMs) continue;

    const promptTokens = num(evt.input_tokens);
    const cacheReadTokens = num(evt.cache_read_tokens);
    const outputTokens = num(evt.output_tokens);
    const thinkingTokens = num(evt.thinking_tokens);
    if (!promptTokens && !cacheReadTokens && !outputTokens && !thinkingTokens) continue;

    const freshInput = Math.max(0, promptTokens - cacheReadTokens);
    const model = str(evt.model) || 'unknown';
    const stepIdx = typeof evt.step_index === 'number' ? evt.step_index : rows.length;

    rows.push({
      timestamp: ts,
      agent: 'antigravity',
      provider: 'google-antigravity',
      process: 'token-adapter-antigravity',
      subscription: 'google',
      model,
      model_raw: model,
      input_tokens: freshInput,
      output_tokens: outputTokens,
      total_tokens: freshInput + outputTokens,
      latency_ms: 0,
      overhead_ms: null,
      prompt_preview: '',
      tokens_estimated: 0,
      cache_read_tokens: cacheReadTokens,
      cache_write_tokens: 0,
      reasoning_tokens: thinkingTokens,
      user_hash: ADAPTER_USER_HASH_ANTIGRAVITY,
      task_id: '',
      tool_call_id: `${convId}:step:${stepIdx}:${model}`,
      parent_call_id: '',
      granularity_tier: 'per-turn',
      project: opts.project || '',
    });
  }

  return rows;
}
