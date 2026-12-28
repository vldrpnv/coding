/**
 * CodexSessionReader - File-watching reader for OpenAI Codex CLI rollout JSONL files.
 *
 * Watches `$CODEX_HOME/sessions/` recursively for `rollout-*.jsonl` files (active
 * sessions append plain JSONL before archiving to `.jsonl.zst`) and emits `message`
 * and `exchange` events matching PiSessionReader's contract.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && (b.type === 'input_text' || b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

class CodexSessionReader extends EventEmitter {
  constructor(sessionsDir, options = {}) {
    super();
    this.transcriptDir = sessionsDir || path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
    this.encoding = options.encoding || 'utf-8';
    this.pollInterval = options.pollInterval || 1000;
    this.fileOffsets = new Map();
    this.sessionMeta = new Map();
    this.pendingExchange = null;
    this._pollTimer = null;
    this.stats = { filesProcessed: 0, messagesEmitted: 0, exchangesEmitted: 0, errors: 0, startTime: null };
  }

  _listRollouts(dir, depth = 0, out = []) {
    if (depth > 4) return out;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) this._listRollouts(full, depth + 1, out);
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) out.push(full);
    }
    return out;
  }

  parseLine(line, filePath) {
    if (!line.trim()) return null;
    let evt;
    try { evt = JSON.parse(line); } catch { return null; }
    if (!evt || typeof evt !== 'object') return null;
    const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : {};

    if (evt.type === 'session_meta') {
      this.sessionMeta.set(filePath, {
        sessionId: payload.id || payload.session_id || '',
        cwd: payload.cwd || '',
        model: payload.model || '',
      });
      return null;
    }
    if (evt.type === 'turn_context') {
      const meta = this.sessionMeta.get(filePath) || {};
      if (payload.model) meta.model = payload.model;
      if (payload.cwd && !meta.cwd) meta.cwd = payload.cwd;
      this.sessionMeta.set(filePath, meta);
      return null;
    }
    if (evt.type !== 'response_item' || payload.type !== 'message') return null;
    if (payload.role !== 'user' && payload.role !== 'assistant') return null;

    const text = extractText(payload.content);
    if (!text) return null;
    const meta = this.sessionMeta.get(filePath) || {};
    return {
      role: payload.role,
      content: text,
      timestamp: evt.timestamp || new Date().toISOString(),
      metadata: {
        agent: 'codex',
        sessionId: meta.sessionId || path.basename(filePath, '.jsonl'),
        cwd: meta.cwd || '',
        model: meta.model || '',
      },
    };
  }

  _processFile(filePath) {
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
      const msg = this.parseLine(line, filePath);
      if (!msg) continue;
      this.stats.messagesEmitted += 1;
      this.emit('message', msg);
      if (msg.role === 'user') {
        this.pendingExchange = { user: msg, assistant: null, toolCalls: [] };
      } else if (msg.role === 'assistant' && this.pendingExchange) {
        this.pendingExchange.assistant = msg;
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
      for (const f of this._listRollouts(this.transcriptDir)) {
        try { this._processFile(f); } catch { this.stats.errors += 1; }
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

export default CodexSessionReader;
