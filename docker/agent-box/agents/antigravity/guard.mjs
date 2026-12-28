/**
 * Antigravity CLI (`agy`) guard hook — invoked by ~/.gemini/config/hooks.json.
 *
 * CRITICAL (per official Antigravity hooks docs): user/workspace PreToolUse
 * hooks FAIL OPEN on non-zero exit, timeout, crash, or invalid JSON. Therefore
 * this script MUST always exit 0 and emit {"decision":"deny","reason":"..."}
 * whenever a call is blocked or an internal error occurs.
 */

import { checkCall } from '../guard-hook.mjs';

const phase = process.argv[2] === 'post' ? 'post' : 'pre';

function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { buf += chunk; });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', () => resolve(buf));
  });
}

function deny(reason) {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason }));
}

async function main() {
  let event = {};
  try {
    event = JSON.parse(await readStdin() || '{}');
  } catch (err) {
    if (phase === 'pre') deny(`🔴 Constraint guard could not parse Antigravity hook input (${err.message}) — blocked (fail-closed).`);
    else process.stdout.write('{}');
    return;
  }

  const toolCall = event.toolCall && typeof event.toolCall === 'object' ? event.toolCall : {};
  const verdict = await checkCall('antigravity', {
    tool_name: toolCall.name || 'unknown',
    tool_input: toolCall.args || {},
    tool_use_id: toolCall.id || '',
    session_id: event.conversationId || '',
    cwd: event.cwd || process.cwd(),
  }, phase);

  if (phase === 'pre') {
    if (!verdict.allow) deny(verdict.message);
    else process.stdout.write(JSON.stringify({ decision: 'allow' }));
  } else {
    if (!verdict.allow) {
      process.stdout.write(JSON.stringify({ overwriteResult: verdict.message }));
    } else {
      process.stdout.write('{}');
    }
  }
}

main()
  .catch((err) => {
    if (phase === 'pre') deny(`🔴 Constraint guard crashed (${err.message}) — blocked (fail-closed).`);
    else process.stdout.write('{}');
  })
  .finally(() => {
    // Always exit 0 so Antigravity honors the JSON decision instead of failing open.
    process.exit(0);
  });
