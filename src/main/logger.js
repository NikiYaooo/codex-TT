'use strict';

const fs = require('fs');
const path = require('path');

function stamp() {
  return new Date().toISOString();
}

class Logger {
  constructor(dir, { enabled = true } = {}) {
    this.dir = dir;
    this.enabled = enabled;
    this.file = path.join(dir, 'app.log');
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      this.enabled = false;
    }
  }

  _write(level, args) {
    const line = `[${stamp()}] [${level}] ${args.map((value) => {
      if (typeof value === 'string') return value;
      if (value instanceof Error) return value.stack || value.message;
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }).join(' ')}`;
    if (level === 'ERROR') console.error(line);
    else if (level === 'WARN') console.warn(line);
    else if (process.env.CODEX_RESUME_DEBUG) console.log(line);
    if (!this.enabled) return;
    try {
      const stat = fs.statSync(this.file, { throwIfNoEntry: false });
      if (stat && stat.size > 5 * 1024 * 1024) {
        const old = `${this.file}.1`;
        try { fs.rmSync(old, { force: true }); } catch {}
        fs.renameSync(this.file, old);
      }
      fs.appendFileSync(this.file, `${line}\n`, 'utf8');
    } catch {
      // Logging must never take the app down.
    }
  }

  info(...args) { this._write('INFO', args); }
  warn(...args) { this._write('WARN', args); }
  error(...args) { this._write('ERROR', args); }
  debug(...args) { this._write('DEBUG', args); }
}

module.exports = { Logger };
