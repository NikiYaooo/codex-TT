'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_PROMPT = [
  '上一轮因 Codex 额度上限中断。请从断点继续未完成的任务：',
  '先检查当前工作区和已有进度，避免重复已完成的操作，然后继续完成原目标。',
  '如果再次遇到额度上限，请停止并报告。',
].join('');

const DEFAULT_SETTINGS = Object.freeze({
  autoResume: true,
  allowCredits: false,
  forceApprovalNever: false,
  nativeQueueFallback: true,
  maxAttempts: 5,
  maxConcurrent: 2,
  staggerMs: 10_000,
  pollMs: 60_000,
  idlePollMs: 180_000,
  followForeground: true,
  preventSleep: true,
  autoStart: false,
  startCollapsed: false,
  dockSide: 'right',
  placement: 'auto',
  prompt: DEFAULT_PROMPT,
  codexBinaryPath: '',
  networkMode: 'auto',
});

const SETTING_LIMITS = {
  maxAttempts: [1, 50],
  maxConcurrent: [1, 8],
  staggerMs: [0, 120_000],
  pollMs: [15_000, 15 * 60_000],
  idlePollMs: [30_000, 30 * 60_000],
};

function clampNumber(key, value) {
  const limits = SETTING_LIMITS[key];
  if (!limits) return value;
  const number = Number(value);
  if (!Number.isFinite(number)) return undefined;
  return Math.min(limits[1], Math.max(limits[0], Math.round(number)));
}

class Store {
  constructor(filePath, logger) {
    this.filePath = filePath;
    this.logger = logger;
    this.data = this._load();
  }

  _fresh() {
    return {
      version: 1,
      settings: { ...DEFAULT_SETTINGS },
      arms: {},
      window: { collapsed: false },
    };
  }

  _load() {
    const fresh = this._fresh();
    let raw;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return fresh;
    }
    try {
      const parsed = JSON.parse(raw);
      const settings = {};
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        settings[key] = Object.prototype.hasOwnProperty.call(parsed.settings || {}, key)
          ? parsed.settings[key]
          : DEFAULT_SETTINGS[key];
      }
      return {
        version: 1,
        settings,
        arms: parsed.arms && typeof parsed.arms === 'object' ? parsed.arms : {},
        window: {
          collapsed: Boolean(parsed.window && parsed.window.collapsed),
        },
      };
    } catch (error) {
      this.logger && this.logger.error('state.json 解析失败，已重置', error.message);
      try {
        fs.renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
      } catch {}
      return fresh;
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (error) {
      this.logger && this.logger.error('保存 state.json 失败', error.message);
    }
  }

  get settings() {
    return this.data.settings;
  }

  updateSettings(patch) {
    if (!patch || typeof patch !== 'object') return;
    for (const [key, rawValue] of Object.entries(patch)) {
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) continue;
      const defaultValue = DEFAULT_SETTINGS[key];
      if (typeof defaultValue === 'boolean') {
        if (typeof rawValue === 'boolean') this.data.settings[key] = rawValue;
      } else if (typeof defaultValue === 'number') {
        const value = clampNumber(key, rawValue);
        if (value !== undefined) this.data.settings[key] = value;
      } else if (typeof defaultValue === 'string') {
        if (typeof rawValue === 'string') {
          let value = rawValue;
          if (key === 'dockSide' && !['left', 'right'].includes(value)) value = 'right';
          if (key === 'placement' && !['auto', 'inside'].includes(value)) value = 'auto';
          if (key === 'networkMode' && !['auto', 'system', 'direct'].includes(value)) value = 'auto';
          if (key === 'prompt') value = value.slice(0, 4000);
          if (key === 'codexBinaryPath') value = value.trim();
          this.data.settings[key] = value;
        }
      }
    }
    this.save();
  }

  setCollapsed(collapsed) {
    this.data.window.collapsed = Boolean(collapsed);
    this.save();
  }

  arms() {
    return this.data.arms;
  }

  setArm(threadId, record) {
    this.data.arms[threadId] = record;
    this.save();
  }

  removeArm(threadId) {
    if (Object.prototype.hasOwnProperty.call(this.data.arms, threadId)) {
      delete this.data.arms[threadId];
      this.save();
    }
  }
}

module.exports = {
  DEFAULT_PROMPT,
  DEFAULT_SETTINGS,
  Store,
};
