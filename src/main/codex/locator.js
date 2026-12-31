'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { runCommand, findExecutableOnPath, isDirectory, isFile, textFilesIn } = require('../process-utils');

const VERSION_PATTERN = /codex(?:-cli)?\s+([0-9][^\s]*)/i;

function uniquePaths(paths) {
  const seen = new Set();
  const result = [];
  for (const value of paths) {
    if (!value) continue;
    const resolved = path.resolve(value);
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(resolved);
  }
  return result;
}

class CodexLocator {
  constructor({ logger, userDataDir }) {
    this.logger = logger;
    this.userDataDir = userDataDir;
    this.current = null;
    this.capabilities = null;
    this.capabilitiesPromise = null;
  }

  get home() {
    return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  }

  async resolve({ force = false, overridePath = '' } = {}) {
    const now = Date.now();
    const override = typeof overridePath === 'string' ? overridePath.trim() : '';
    if (
      !force
      && this.current
      && this.current.overridePath === override
      && now - this.current.resolvedAt < 60_000
      && isFile(this.current.path)
    ) {
      return this.current;
    }

    const candidates = this._candidates(override);
    const checked = [];
    for (const candidate of candidates) {
      const versionResult = await this._readVersion(candidate.path);
      checked.push({ ...candidate, ...versionResult });
      if (versionResult.valid) {
        const info = {
          path: candidate.path,
          source: candidate.source,
          mtimeMs: candidate.mtimeMs,
          version: versionResult.version,
          rawVersion: versionResult.raw,
          overridePath: override,
          resolvedAt: now,
          candidates: checked,
        };
        this.current = info;
        return info;
      }
    }
    this.current = null;
    return {
      path: null,
      source: null,
      version: null,
      overridePath: override,
      resolvedAt: now,
      candidates: checked,
      error: override ? '手动指定的 codex.exe 不可用' : '未找到可用的 codex.exe',
    };
  }

  _candidates(override) {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const home = os.homedir();
    const paths = [];
    if (override) paths.push({ path: override, source: 'override' });

    const desktopBin = path.join(local, 'OpenAI', 'Codex', 'bin');
    if (isDirectory(desktopBin)) {
      for (const entry of textFilesIn(desktopBin)) {
        if (!entry.isDirectory()) continue;
        const exe = path.join(desktopBin, entry.name, 'codex.exe');
        if (isFile(exe)) paths.push({ path: exe, source: 'Codex 桌面版自带' });
      }
      const direct = path.join(desktopBin, 'codex.exe');
      if (isFile(direct)) paths.push({ path: direct, source: 'Codex 桌面版自带' });
    }

    const extra = [
      path.join(home, '.codex', 'bin', 'codex.exe'),
      path.join(local, 'Programs', 'OpenAI', 'Codex', 'codex.exe'),
      path.join(local, 'Programs', 'Codex', 'codex.exe'),
      findExecutableOnPath('codex.exe'),
    ];
    for (const value of extra) {
      if (value && isFile(value)) paths.push({ path: value, source: '本机 Codex CLI' });
    }

    const uniq = uniquePaths(paths.map((item) => item.path)).map((resolved) => {
      const original = paths.find((item) => path.resolve(item.path) === resolved);
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(resolved).mtimeMs; } catch {}
      return { path: resolved, source: original ? original.source : 'discovered', mtimeMs };
    });

    // Newest first: a Codex desktop update adds a new bin/<hash> directory.
    return uniq.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  async _readVersion(exe) {
    const result = await runCommand(exe, ['--version'], { timeoutMs: 8_000 });
    const raw = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    const match = VERSION_PATTERN.exec(raw);
    const valid = Boolean(match || (result.code === 0 && raw));
    return {
      valid,
      version: match ? match[1] : (result.code === 0 ? raw.replace(/^codex(?:-cli)?\s*/i, '').split(/\s+/)[0] : null),
      raw,
      error: result.error || null,
    };
  }

  async getCapabilities(binaryInfo) {
    if (this.capabilities && this.capabilities.path === binaryInfo.path && this.capabilities.version === binaryInfo.version) {
      return this.capabilities;
    }
    if (this.capabilitiesPromise) return this.capabilitiesPromise;
    this.capabilitiesPromise = this._probeCapabilities(binaryInfo)
      .catch((error) => ({
        available: false,
        error: error.message,
        methods: [],
        supported: {},
        generatedAt: Date.now(),
      }))
      .then((result) => {
        this.capabilities = { ...result, path: binaryInfo.path, version: binaryInfo.version };
        this.capabilitiesPromise = null;
        return this.capabilities;
      });
    return this.capabilitiesPromise;
  }

  async _probeCapabilities(binaryInfo) {
    const outRoot = path.join(this.userDataDir, 'protocol');
    const key = crypto.createHash('sha1')
      .update([binaryInfo.path, binaryInfo.version, String(binaryInfo.mtimeMs || '')].join('|'))
      .digest('hex')
      .slice(0, 12);
    const outDir = path.join(outRoot, key);
    const metaFile = path.join(outDir, 'meta.json');
    if (isFile(metaFile)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        if (Array.isArray(meta.methods)) return meta;
      } catch {}
    }

    fs.mkdirSync(outDir, { recursive: true });
    const result = await runCommand(
      binaryInfo.path,
      ['app-server', 'generate-json-schema', '--experimental', '--out', outDir],
      { timeoutMs: 30_000 },
    );
    if (result.code !== 0) {
      return {
        available: false,
        error: (result.stderr || result.stdout || result.error || 'schema generation failed').trim().slice(0, 500),
        methods: [],
        supported: {},
        generatedAt: Date.now(),
      };
    }
    const clientRequestFile = path.join(outDir, 'ClientRequest.json');
    if (!isFile(clientRequestFile)) {
      return {
        available: false,
        error: 'schema bundle missing ClientRequest.json',
        methods: [],
        supported: {},
        generatedAt: Date.now(),
      };
    }
    const schema = JSON.parse(fs.readFileSync(clientRequestFile, 'utf8'));
    const methods = [];
    for (const variant of schema.oneOf || []) {
      const values = variant && variant.properties && variant.properties.method && variant.properties.method.enum;
      if (Array.isArray(values)) methods.push(...values);
    }
    const unique = [...new Set(methods)].sort();
    const supported = {
      rateLimits: unique.includes('account/rateLimits/read'),
      threadList: unique.includes('thread/list'),
      threadTurnsList: unique.includes('thread/turns/list'),
      threadRead: unique.includes('thread/read'),
      threadResume: unique.includes('thread/resume'),
      turnStart: unique.includes('turn/start'),
      turnInterrupt: unique.includes('turn/interrupt'),
      goalGet: unique.includes('thread/goal/get'),
      goalSet: unique.includes('thread/goal/set'),
      queueAdd: unique.includes('thread/queue/add'),
      queueStart: unique.includes('thread/queue/start'),
    };
    const meta = {
      available: true,
      generatedAt: Date.now(),
      cliVersion: binaryInfo.version,
      methods: unique,
      supported,
    };
    try {
      fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2), 'utf8');
    } catch {}
    return meta;
  }
}

module.exports = { CodexLocator };
