/**
 * Codex CLI guard hook — invoked by /etc/codex/hooks.json (root-owned in the box).
 *
 * Translates Codex's PreToolUse / PostToolUse stdin payload into guard-hook.mjs's
 * contract. Fails closed on PreToolUse errors by returning permissionDecision: "deny".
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

async function main() {
  let payload = {};
  try {
    payload = JSON.parse(await readStdin() || '{}');
  } catch (err) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: phase === 'post' ? 'PostToolUse' : 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `🔴 Constraint guard could not parse Codex hook input (${err.message}) — blocked (fail-closed).`,
      },
    }));
    process.exit(0);
  }

  const verdict = await checkCall('codex', {
    tool_name: payload.tool_name || payload.toolName || 'unknown',
    tool_input: payload.tool_input || payload.toolInput || {},
    tool_use_id: payload.tool_use_id || payload.toolUseId || '',
    session_id: payload.session_id || payload.sessionId || '',
    cwd: payload.cwd || process.cwd(),
  }, phase);

  if (phase === 'pre' && !verdict.allow) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: verdict.message,
      },
    }));
  } else if (phase === 'post' && !verdict.allow) {
    process.stdout.write(JSON.stringify({
      systemMessage: verdict.message,
    }));
  } else {
    process.stdout.write('{}');
  }
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: phase === 'post' ? 'PostToolUse' : 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `🔴 Constraint guard crashed (${err.message}) — blocked (fail-closed).`,
    },
  }));
  process.exit(0);
});
