'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function runCommand(exe, args, options = {}) {
  const {
    cwd,
    env,
    timeoutMs = 20_000,
    windowsHide = true,
    maxBytes = 2 * 1024 * 1024,
  } = options;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let child;
    try {
      child = spawn(exe, args, {
        cwd,
        env: { ...process.env, ...(env || {}) },
        windowsHide,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        code: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: error.message,
        durationMs: 0,
      });
      return;
    }

    const started = Date.now();
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, timeoutMs);

    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout,
        stderr,
        timedOut,
        error: error || (timedOut ? `timed out after ${timeoutMs}ms` : null),
        durationMs: Date.now() - started,
      });
    };

    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxBytes) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < maxBytes) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => finish(null, error.message));
    child.on('close', (code) => finish(code, null));
  });
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function textFilesIn(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function findExecutableOnPath(name) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

module.exports = {
  findExecutableOnPath,
  isDirectory,
  isFile,
  runCommand,
  textFilesIn,
};
