/**
 * AntigravitySessionReader - File-watching reader for Google Antigravity CLI
 * (`agy`) `transcript.jsonl` conversation logs.
 *
 * Watches `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`
 * (and `~/.gemini/antigravity/brain/...` when shared with the Antigravity App) and
 * emits `message` and `exchange` events matching PiSessionReader's contract.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

class AntigravitySessionReader extends EventEmitter {
  constructor(brainDirs, options = {}) {
    super();
    const home = os.homedir();
    this.brainDirs = Array.isArray(brainDirs)
      ? brainDirs
      : brainDirs
        ? [brainDirs]
        : [
            path.join(home, '.gemini', 'antigravity-cli', 'brain'),
            path.join(home, '.gemini', 'antigravity', 'brain'),
          ];
    this.encoding = options.encoding || 'utf-8';
    this.pollInterval = options.pollInterval || 1000;
    this.fileOffsets = new Map();
    this.pendingExchange = null;
    this._pollTimer = null;
    this.stats = { filesProcessed: 0, messagesEmitted: 0, exchangesEmitted: 0, errors: 0, startTime: null };
  }

  _listTranscripts() {
    const out = [];
    for (const root of this.brainDirs) {
      let entries;
      try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const full = path.join(root, e.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (fs.existsSync(full)) out.push({ conversationId: e.name, filePath: full });
      }
    }
    return out;
  }

  parseLine(line, conversationId) {
    if (!line.trim()) return null;
    let evt;
    try { evt = JSON.parse(line); } catch { return null; }
    if (!evt || typeof evt !== 'object') return null;

    if (evt.type === 'USER_INPUT' && typeof evt.content === 'string' && evt.content) {
      return {
        role: 'user',
        content: evt.content,
        timestamp: evt.created_at || new Date().toISOString(),
        metadata: { agent: 'antigravity', sessionId: conversationId, stepIndex: evt.step_index },
      };
    }

    if (evt.type === 'PLANNER_RESPONSE') {
      const content = typeof evt.content === 'string' ? evt.content : '';
      const toolCalls = Array.isArray(evt.tool_calls) ? evt.tool_calls : [];
      if (!content && toolCalls.length === 0) return null;
      return {
        role: 'assistant',
        content,
        timestamp: evt.created_at || new Date().toISOString(),
        toolCalls,
        metadata: {
          agent: 'antigravity',
          sessionId: conversationId,
          model: evt.model || '',
          stepIndex: evt.step_index,
          inputTokens: evt.input_tokens || 0,
          cacheReadTokens: evt.cache_read_tokens || 0,
          outputTokens: evt.output_tokens || 0,
        },
      };
    }

    return null;
  }

  _processFile(conversationId, filePath) {
    let st;
    try { st = fs.statSync(filePath); } catch { return; }
    const offset = this.fileOffsets.get(filePath) || 0;
    if (st.size <= offset) return;

    let chunk;
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(st.size - offset);
      const read = fs.readSync(fd, buf, 0, buf.length, offset);
      chunk = buf.subarray(0, read).toString(this.encoding);
    } finally {
      fs.closeSync(fd);
    }

    const lastNl = chunk.lastIndexOf('\n');
    if (lastNl < 0) return;
    this.fileOffsets.set(filePath, offset + Buffer.byteLength(chunk.slice(0, lastNl + 1), this.encoding));

    for (const line of chunk.slice(0, lastNl).split('\n')) {
      const msg = this.parseLine(line, conversationId);
      if (!msg) continue;
      this.stats.messagesEmitted += 1;
      this.emit('message', msg);
      if (msg.role === 'user') {
        this.pendingExchange = { user: msg, assistant: null, toolCalls: [] };
      } else if (msg.role === 'assistant' && this.pendingExchange) {
        this.pendingExchange.assistant = msg;
        if (msg.toolCalls) this.pendingExchange.toolCalls.push(...msg.toolCalls);
        this.stats.exchangesEmitted += 1;
        this.emit('exchange', this.pendingExchange);
        this.pendingExchange = null;
      }
    }
    this.stats.filesProcessed += 1;
  }

  start() {
    this.stats.startTime = new Date().toISOString();
    const tick = () => {
      for (const { conversationId, filePath } of this._listTranscripts()) {
        try { this._processFile(conversationId, filePath); } catch { this.stats.errors += 1; }
      }
    };
    tick();
    this._pollTimer = setInterval(tick, this.pollInterval);
    if (typeof this._pollTimer.unref === 'function') this._pollTimer.unref();
  }

  stop() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }
}

export default AntigravitySessionReader;
