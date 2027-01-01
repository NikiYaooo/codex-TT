'use strict';

const { spawn } = require('child_process');
const { EventEmitter } = require('events');

/**
 * Minimal JSON-RPC-over-stdio client for `codex app-server`.
 *
 * A fresh process is opened for each logical operation. This keeps the tool
 * independent from the app-server instance owned by the Codex desktop app and
 * means a protocol/process failure only affects the current operation.
 */
class CodexRpcSession extends EventEmitter {
  constructor(options) {
    super();
    const {
      binaryPath,
      cwd,
      env,
      logger,
      appVersion = '1.0.4',
      clientName = 'codex-tt',
      optOutNotificationMethods = null,
    } = options;
    this.binaryPath = binaryPath;
    this.cwd = cwd;
    this.env = env;
    this.logger = logger;
    this.appVersion = appVersion;
    this.clientName = clientName;
    this.optOutNotificationMethods = optOutNotificationMethods;
    this.child = null;
    this.connected = false;
    this.closed = false;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.closePromise = null;
    this.onServerRequest = null;
    this.initializeResult = null;
  }

  async connect(timeoutMs = 15_000) {
    if (this.connected) return this;
    this.child = spawn(this.binaryPath, ['app-server'], {
      cwd: this.cwd,
      env: { ...process.env, ...(this.env || {}) },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this._onStdout(chunk));
    this.child.stderr.on('data', (chunk) => {
      if (this.stderr.length < 32_000) this.stderr += chunk;
    });
    this.child.on('error', (error) => {
      this.logger && this.logger.error('codex app-server 启动失败', error.message);
      this._onExit(null, error.message);
    });
    this.child.on('close', (code, signal) => this._onExit(code, signal));
    this.connected = true;

    const capabilities = { experimentalApi: true };
    if (Array.isArray(this.optOutNotificationMethods) && this.optOutNotificationMethods.length > 0) {
      capabilities.optOutNotificationMethods = this.optOutNotificationMethods;
    }
    const result = await this.request('initialize', {
      clientInfo: {
        name: this.clientName,
        title: 'codex-TT',
        version: this.appVersion,
      },
      capabilities,
    }, { timeoutMs });
    this.initializeResult = result;
    this.notify('initialized');
    return this;
  }

  _write(message) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('app-server stdin 已关闭');
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params, options = {}) {
    if (!this.connected) return Promise.reject(new Error('app-server 尚未连接'));
    const timeoutMs = options.timeoutMs || 20_000;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this._write({ id, method, params: params === undefined ? {} : params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params) {
    try {
      this._write({ method, params: params === undefined ? {} : params });
    } catch (error) {
      this.logger && this.logger.error('app-server 通知发送失败', method, error.message);
    }
  }

  respond(id, response) {
    if (id === undefined || id === null) return;
    try {
      this._write({ id, ...response });
    } catch (error) {
      this.logger && this.logger.error('app-server 响应发送失败', error.message);
    }
  }

  _onStdout(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.logger && this.logger.warn('app-server 返回了非 JSON 行');
        continue;
      }
      this._dispatch(message);
    }
    if (this.buffer.length > 16 * 1024 * 1024) {
      this.logger && this.logger.error('app-server stdout 缓冲过大，强制关闭');
      this.close();
    }
  }

  _dispatch(message) {
    if (!message || typeof message !== 'object') return;
    const hasId = message.id !== undefined && message.id !== null;

    if (hasId && typeof message.method === 'string') {
      this._handleServerRequest(message);
      return;
    }

    if (hasId) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const error = new Error(message.error.message || 'app-server 返回错误');
        error.code = message.error.code;
        error.data = message.error.data;
        error.method = pending.method;
        pending.reject(error);
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method === 'string') {
      this.emit('notification', message.method, message.params || {}, message);
    }
  }

  async _handleServerRequest(message) {
    const method = message.method;
    let handler = this.onServerRequest;
    if (typeof handler !== 'function') {
      this.respond(message.id, {
        error: {
          code: -32601,
          message: `codex-tt 不支持 ${method}`,
        },
      });
      return;
    }
    try {
      const response = await handler(message);
      if (response && typeof response === 'object') {
        this.respond(message.id, response);
      } else {
        this.respond(message.id, {
          error: {
            code: -32601,
            message: `codex-tt 未处理 ${method}`,
          },
        });
      }
    } catch (error) {
      this.respond(message.id, {
        error: { code: -32603, message: error.message || 'request handler failed' },
      });
    }
  }

  _onExit(code, signal) {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    const reason = signal
      ? `app-server 已退出（${signal}）`
      : `app-server 已退出（code=${code}）`;
    this.logger && this.logger.info(reason, this.stderr ? `stderr=${this.stderr.slice(-400)}` : '');
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pending.clear();
    this.emit('closed', { code, signal, stderr: this.stderr });
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closePromise = new Promise((resolve) => {
      if (!this.child || this.closed) {
        resolve();
        return;
      }
      const finish = () => resolve();
      this.child.once('close', finish);
      try { this.child.stdin.end(); } catch {}
      setTimeout(() => {
        try { this.child.kill(); } catch {}
        resolve();
      }, 400);
    });
    return this.closePromise;
  }
}

module.exports = { CodexRpcSession };
