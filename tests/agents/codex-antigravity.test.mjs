import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildCodexTokenRows } from '../../lib/lsl/token/codex-token-rows.mjs';
import { buildAntigravityTokenRows } from '../../lib/lsl/token/antigravity-token-rows.mjs';
import { preLaunchWiring, proxyRouting } from '../../lib/agents/proxy-routing.mjs';
import { boxRunArgs, BOX_HOME_VOLUME_CODEX, BOX_ANTIGRAVITY_BRAIN, BOX_GCLOUD_DIR } from '../../scripts/agent-box.mjs';
import { argvForAgent } from '../../lib/experiments/agent-headless.mjs';
import { KNOWN_AGENTS, resolveAgent } from '../../lib/kgbench/agents.mjs';
import { AUTO_MEASURE_AGENTS } from '../../lib/measurement/foreground-sessions.mjs';
import contextGauge from '../../lib/statusline/context-gauge.cjs';
const { hasContextReader } = contextGauge;

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('codex token rows', () => {
  it('computes deltas from cumulative token_count events and strips cached tokens from fresh input', () => {
    const text = [
      JSON.stringify({ timestamp: '2026-12-01T10:00:00Z', type: 'session_meta', payload: { id: 'sess-123', cwd: '/work/myrepo' } }),
      JSON.stringify({ timestamp: '2026-12-01T10:00:01Z', type: 'turn_context', payload: { model: 'gpt-6.1-terra' } }),
      JSON.stringify({
        timestamp: '2026-12-01T10:00:02Z', type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 100, output_tokens: 200, reasoning_output_tokens: 50 } },
        },
      }),
      // Duplicate snapshot: must NOT emit a second row.
      JSON.stringify({
        timestamp: '2026-12-01T10:00:03Z', type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 100, output_tokens: 200, reasoning_output_tokens: 50 } },
        },
      }),
      // Next turn: delta is +500 input (+300 cached, +0 write), +100 output.
      JSON.stringify({
        timestamp: '2026-12-01T10:00:04Z', type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 1500, cached_input_tokens: 900, cache_write_input_tokens: 100, output_tokens: 300, reasoning_output_tokens: 75 } },
        },
      }),
    ].join('\n');

    const rows = buildCodexTokenRows('/tmp/rollout-sess-123.jsonl', { text });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].user_hash, 'codadt');
    assert.equal(rows[0].input_tokens, 300); // 1000 - 600 - 100
    assert.equal(rows[0].cache_read_tokens, 600);
    assert.equal(rows[0].cache_write_tokens, 100);
    assert.equal(rows[0].output_tokens, 200);
    assert.equal(rows[0].total_tokens, 500); // fresh + output
    assert.equal(rows[0].model, 'gpt-6.1-terra');
    assert.equal(rows[1].input_tokens, 200); // delta 500 - 300
    assert.equal(rows[1].output_tokens, 100);
    assert.equal(rows[1].reasoning_tokens, 25);
    assert.notEqual(rows[0].tool_call_id, rows[1].tool_call_id);
  });
});

describe('antigravity token rows', () => {
  it('extracts PLANNER_RESPONSE steps with fresh input = input_tokens - cache_read_tokens', () => {
    const text = [
      JSON.stringify({ type: 'USER_INPUT', step_index: 0, created_at: '2026-12-01T10:00:00Z', content: 'hi' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-12-01T10:00:02Z',
        model: 'gemini-3.6-flash-medium', input_tokens: 10415, cache_read_tokens: 8113, output_tokens: 657, thinking_tokens: 616,
      }),
      JSON.stringify({ type: 'GENERIC', step_index: 2, created_at: '2026-12-01T10:00:03Z', content: 'tool result' }),
    ].join('\n');

    const p = '/home/u/.gemini/antigravity-cli/brain/conv-xyz/.system_generated/logs/transcript.jsonl';
    const rows = buildAntigravityTokenRows(p, { text, project: 'demo' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_hash, 'agyadt');
    assert.equal(rows[0].agent, 'antigravity');
    assert.equal(rows[0].input_tokens, 2302); // 10415 - 8113
    assert.equal(rows[0].cache_read_tokens, 8113);
    assert.equal(rows[0].output_tokens, 657);
    assert.equal(rows[0].reasoning_tokens, 616);
    assert.equal(rows[0].total_tokens, 2959);
    assert.equal(rows[0].tool_call_id, 'conv-xyz:step:1:gemini-3.6-flash-medium');
    assert.equal(rows[0].project, 'demo');
  });
});

describe('subscription-safe routing and box staging', () => {
  it('strips API keys for codex and antigravity so subscription auth is never bypassed', async () => {
    const cPre = await preLaunchWiring('codex', { OPENAI_API_KEY: 'sk-x', CODEX_API_KEY: 'cx-x', CODEX_HOME: '/custom/codex' });
    assert.deepEqual(cPre.unset, ['OPENAI_API_KEY', 'CODEX_API_KEY']);
    assert.equal(cPre.set.CODEX_HOME, '/custom/codex');

    const aPre = await preLaunchWiring('antigravity', { GEMINI_API_KEY: 'gk-x', GOOGLE_API_KEY: 'go-x', AGY_ADC_AUTH: 'true' });
    assert.deepEqual(aPre.unset, ['GEMINI_API_KEY', 'GOOGLE_API_KEY']);
    assert.equal(aPre.set.AGY_ADC_AUTH, 'true');

    const cRoute = await proxyRouting('codex', { CODING_PROXY_ROUTE: '1' }, { probe: async () => true, tries: 1, retryDelayMs: 0 });
    assert.ok(cRoute.unset.includes('OPENAI_API_KEY'));
    assert.equal(cRoute.abort, undefined);

    const aRoute = await proxyRouting('antigravity', { CODING_PROXY_ROUTE: '1' }, { probe: async () => true, tries: 1, retryDelayMs: 0 });
    assert.ok(aRoute.unset.includes('GEMINI_API_KEY'));
    assert.equal(aRoute.abort, undefined);
  });

  it('mounts subscription auth and session dirs safely in boxRunArgs', () => {
    const codexArgs = boxRunArgs({
      agent: 'codex', cwd: '/work/app', codingRepo: '/work/coding',
      env: { CODEX_HOME: '/host/.codex' }, exists: () => false,
      codexAuthFile: '/host/.coding/box/codex/auth.json',
      codexSessionsDir: '/host/.codex/sessions',
    });
    assert.ok(codexArgs.includes(`CODEX_HOME=${BOX_HOME_VOLUME_CODEX}`));
    assert.ok(codexArgs.includes(`/host/.coding/box/codex/auth.json:${BOX_HOME_VOLUME_CODEX}/auth.json`));
    assert.ok(codexArgs.includes(`/host/.codex/sessions:${BOX_HOME_VOLUME_CODEX}/sessions`));
    assert.ok(!codexArgs.includes('CODEX_HOME=/host/.codex'));

    const agyArgs = boxRunArgs({
      agent: 'antigravity', cwd: '/work/app', codingRepo: '/work/coding',
      env: { AGY_ADC_AUTH: 'true' }, exists: () => false,
      antigravityBrainDir: '/host/.gemini/antigravity-cli/brain',
      gcloudAdcDir: '/host/.config/gcloud',
    });
    assert.ok(agyArgs.includes(`/host/.gemini/antigravity-cli/brain:${BOX_ANTIGRAVITY_BRAIN}`));
    assert.ok(agyArgs.includes(`/host/.config/gcloud:${BOX_GCLOUD_DIR}:ro`));
    assert.ok(agyArgs.includes('AGY_ADC_AUTH=true'));
  });

  it('antigravity guard exits 0 with decision=deny on malformed stdin (fail-closed despite fail-open runner)', () => {
    const script = path.join(REPO, 'docker/agent-box/agents/antigravity/guard.mjs');
    const r = spawnSync(process.execPath, [script, 'pre'], { input: '{not-json', encoding: 'utf8' });
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'deny');
    assert.match(out.reason, /fail-closed/);
  });

  it('wires experiments, kgbench, auto-measure, and context gauge for both agents', () => {
    assert.ok(argvForAgent('codex', 'fix bug', { model: 'gpt-6.1-terra' }).includes('exec'));
    assert.ok(argvForAgent('antigravity', 'fix bug', { model: 'gemini-3.6-flash-medium' }).includes('stream-json'));
    assert.ok(KNOWN_AGENTS.includes('codex') && KNOWN_AGENTS.includes('antigravity'));
    assert.equal(resolveAgent('codex', { agentsDir: path.join(REPO, 'config/agents') }).binary, 'codex');
    assert.equal(resolveAgent('antigravity', { agentsDir: path.join(REPO, 'config/agents') }).binary, 'agy');
    assert.ok(AUTO_MEASURE_AGENTS.includes('codex') && AUTO_MEASURE_AGENTS.includes('antigravity'));
    assert.equal(hasContextReader('codex'), true);
    assert.equal(hasContextReader('antigravity'), true);
  });
});
