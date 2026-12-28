/**
 * lib/lsl/token/codex-token-rows.mjs
 *
 * Pure extraction layer turning an OpenAI Codex CLI rollout transcript
 * (`rollout-*.jsonl` or zstd-compressed `rollout-*.jsonl.zst`) into
 * `TokenUsageRow`-shaped objects for `token_usage`.
 *
 * Key invariants verified against codex-cli 0.170.0:
 *   1. `event_msg.token_count` reports cumulative `info.total_token_usage` and
 *      per-step `info.last_token_usage`. Summing every event double/triple-counts
 *      re-emitted snapshots; we advance ONLY when `total_token_usage` strictly
 *      increases and emit the delta from the previous total (or `last_token_usage`
 *      on the first snapshot).
 *   2. OpenAI wire semantics: `input_tokens` INCLUDES `cached_input_tokens` and
 *      `cache_write_input_tokens`, so `token_usage.input_tokens` stores fresh
 *      input only, with cache columns additive and `total_tokens = fresh + out`.
 *   3. Natural key `<sessionId>:tc:<idx>:<model>` guarantees idempotent re-runs.
 *   4. uid-check gate rejects non-owned files; malformed lines are skipped.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { execFileSync } from 'node:child_process';

import { ADAPTER_USER_HASH_CODEX } from './token-db.mjs';
import { projectOfCwd } from './project-of.mjs';

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function str(v) {
  return typeof v === 'string' ? v : '';
}

function readOwnedText(filePath) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch (err) {
    process.stderr.write(`[token-adapter-codex] stat failed: ${filePath}: ${err.message}\n`);
    return null;
  }
  if (typeof process.getuid === 'function' && typeof st.uid === 'number' && st.uid !== process.getuid()) {
    process.stderr.write(`[token-adapter-codex] skipping non-owned ${filePath} (uid=${st.uid})\n`);
    return null;
  }
  try {
    if (filePath.endsWith('.zst')) {
      return execFileSync('zstd', ['-dc', filePath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    }
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    process.stderr.write(`[token-adapter-codex] read failed: ${filePath}: ${err.message}\n`);
    return null;
  }
}

function deriveSessionId(filePath, metaId) {
  if (metaId) return metaId;
  const base = path.basename(filePath).replace(/\.jsonl(\.zst)?$/, '');
  const m = base.match(/([0-9a-f]{8}-[0-9a-f-]{27})$/i);
  return m ? m[1] : base;
}

/**
 * Parse a Codex rollout transcript into token rows.
 *
 * @param {string} rolloutPath  path to rollout-*.jsonl or rollout-*.jsonl.zst
 * @param {object} [opts]
 * @param {string} [opts.project]   override project id
 * @param {number} [opts.sinceMs]   optional inclusive lower bound on timestamp
 * @param {number} [opts.untilMs]   optional inclusive upper bound on timestamp
 * @param {string} [opts.text]      preloaded JSONL text (tests)
 * @returns {Array<object>}
 */
export function buildCodexTokenRows(rolloutPath, opts = {}) {
  const raw = opts.text !== undefined ? opts.text : readOwnedText(rolloutPath);
  if (raw == null) return [];

  let sessionId = '';
  let sessionCwd = '';
  let activeModel = '';
  let prevTotal = { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  let eventIdx = 0;
  const rows = [];

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    if (!evt || typeof evt !== 'object') continue;

    const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : {};

    if (evt.type === 'session_meta') {
      sessionId = str(payload.id) || str(payload.session_id) || sessionId;
      sessionCwd = str(payload.cwd) || sessionCwd;
      if (payload.model && !activeModel) activeModel = str(payload.model);
      continue;
    }

    if (evt.type === 'turn_context') {
      if (payload.model) activeModel = str(payload.model);
      if (payload.cwd && !sessionCwd) sessionCwd = str(payload.cwd);
      continue;
    }

    if (evt.type !== 'event_msg' || payload.type !== 'token_count') continue;

    const ts = str(evt.timestamp) || new Date().toISOString();
    const tsEpoch = Date.parse(ts);
    if (opts.sinceMs && Number.isFinite(tsEpoch) && tsEpoch < opts.sinceMs) continue;
    if (opts.untilMs && Number.isFinite(tsEpoch) && tsEpoch > opts.untilMs) continue;

    const info = payload.info && typeof payload.info === 'object' ? payload.info : null;
    if (!info) continue;

    const total = info.total_token_usage && typeof info.total_token_usage === 'object'
      ? {
          input: num(info.total_token_usage.input_tokens),
          cached: num(info.total_token_usage.cached_input_tokens),
          cacheWrite: num(info.total_token_usage.cache_write_input_tokens),
          output: num(info.total_token_usage.output_tokens),
          reasoning: num(info.total_token_usage.reasoning_output_tokens),
        }
      : null;

    let delta;
    if (total) {
      const decreased = (
        total.input < prevTotal.input
        || total.output < prevTotal.output
      );
      if (decreased) {
        // Counter reset inside the same rollout file: treat current total as fresh delta.
        delta = { ...total };
      } else {
        delta = {
          input: Math.max(0, total.input - prevTotal.input),
          cached: Math.max(0, total.cached - prevTotal.cached),
          cacheWrite: Math.max(0, total.cacheWrite - prevTotal.cacheWrite),
          output: Math.max(0, total.output - prevTotal.output),
          reasoning: Math.max(0, total.reasoning - prevTotal.reasoning),
        };
      }
      prevTotal = total;
      if (!delta.input && !delta.output && !delta.cached && !delta.cacheWrite && !delta.reasoning) continue;
    } else if (info.last_token_usage && typeof info.last_token_usage === 'object') {
      const last = info.last_token_usage;
      delta = {
        input: num(last.input_tokens),
        cached: num(last.cached_input_tokens),
        cacheWrite: num(last.cache_write_input_tokens),
        output: num(last.output_tokens),
        reasoning: num(last.reasoning_output_tokens),
      };
      if (!delta.input && !delta.output && !delta.cached && !delta.cacheWrite && !delta.reasoning) continue;
    } else {
      continue;
    }

    const freshInput = Math.max(0, delta.input - delta.cached - delta.cacheWrite);
    const sid = deriveSessionId(rolloutPath, sessionId);
    const model = activeModel || 'unknown';
    eventIdx += 1;

    rows.push({
      timestamp: ts,
      agent: 'codex',
      provider: 'openai-chatgpt',
      process: 'token-adapter-codex',
      subscription: 'chatgpt',
      model,
      model_raw: model,
      input_tokens: freshInput,
      output_tokens: delta.output,
      total_tokens: freshInput + delta.output,
      latency_ms: 0,
      overhead_ms: null,
      prompt_preview: '',
      tokens_estimated: 0,
      cache_read_tokens: delta.cached,
      cache_write_tokens: delta.cacheWrite,
      reasoning_tokens: delta.reasoning,
      user_hash: ADAPTER_USER_HASH_CODEX,
      task_id: '',
      tool_call_id: `${sid}:tc:${eventIdx}:${model}`,
      parent_call_id: '',
      granularity_tier: 'per-turn',
      project: opts.project || projectOfCwd(sessionCwd) || '',
    });
  }

  return rows;
}
