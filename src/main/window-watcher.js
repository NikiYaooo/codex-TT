'use strict';

const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('string_decoder');

class WindowWatcher extends EventEmitter {
  constructor({ logger, userDataDir, selfPid = process.pid, intervalMs = 90 }) {
    super();
    this.logger = logger;
    this.userDataDir = userDataDir;
    this.selfPid = selfPid;
    this.intervalMs = intervalMs;
    this.child = null;
    this.stopped = false;
    this.restartTimer = null;
    this.scriptPath = null;
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.lastSnapshot = null;
  }

  _scriptFile() {
    const dir = path.join(this.userDataDir, 'helpers');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'window-watcher.ps1');
    const source = path.join(__dirname, '..', 'helper', 'window-watcher.ps1');
    const content = fs.readFileSync(source, 'utf8');
    let existing = '';
    try { existing = fs.readFileSync(target, 'utf8'); } catch {}
    if (existing !== content) fs.writeFileSync(target, content, 'utf8');
    return target;
  }

  start() {
    this.stopped = false;
    try {
      this.scriptPath = this._scriptFile();
    } catch (error) {
      this.logger && this.logger.error('无法准备窗口监视脚本', error.message);
      return;
    }
    this._spawn();
  }

  _spawn() {
    if (this.stopped) return;
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const executable = fs.existsSync(powershell) ? powershell : 'powershell.exe';
    const args = [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      this.scriptPath,
      '-SelfPid',
      String(this.selfPid),
      '-IntervalMs',
      String(this.intervalMs),
    ];
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
    const child = spawn(executable, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    this.logger && this.logger.info('窗口监视器已启动', { pid: child.pid });

    child.stdout.on('data', (chunk) => {
      this.buffer += this.decoder.write(chunk);
      let index;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        try {
          const snapshot = JSON.parse(line);
          this.lastSnapshot = snapshot;
          this.emit('snapshot', snapshot);
        } catch {
          this.logger && this.logger.warn('窗口监视器输出无法解析', line.slice(0, 120));
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) this.logger && this.logger.warn('窗口监视器 stderr', text.slice(0, 500));
    });
    child.on('error', (error) => {
      this.logger && this.logger.error('窗口监视器启动失败', error.message);
    });
    child.on('exit', (code) => {
      this.child = null;
      if (this.stopped) return;
      this.logger && this.logger.warn('窗口监视器退出，将重启', { code });
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this._spawn();
      }, 2_000);
    });
  }

  stop() {
    this.stopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    if (this.child) {
      try { this.child.kill(); } catch {}
      this.child = null;
    }
  }
}

module.exports = { WindowWatcher };
