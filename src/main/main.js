'use strict';

const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  powerSaveBlocker,
  shell,
} = require('electron');
const path = require('path');
const fs = require('fs');

const { Logger } = require('./logger');
const { Store } = require('./store');
const { CodexLocator } = require('./codex/locator');
const { CodexAdapter } = require('./codex/adapter');
const { Supervisor } = require('./supervisor');
const { WindowWatcher } = require('./window-watcher');
const { WindowDock, EXPANDED_WIDTH } = require('./window-dock');

const isDev = process.argv.includes('--dev');
const APP_ID = 'com.nikityaooo.codex-tt';
app.setAppUserModelId(APP_ID);

let mainWindow = null;
let tray = null;
let windowDock = null;
let windowWatcher = null;
let supervisor = null;
let logger = null;
let store = null;
let locator = null;
let adapter = null;
let capabilities = null;
let lastNotification = null;
let pushTimer = null;
let quitting = false;
let quitPromptOpen = false;
let powerSaveId = null;
let userDataDir = '';
let logsDir = '';

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (windowDock) windowDock.setManualShow(true);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.showInactive();
  });

  app.whenReady().then(initialize).catch((error) => {
    console.error(error);
    app.quit();
  });
}

function compactCapabilities(value) {
  if (!value) return null;
  return {
    available: Boolean(value.available),
    error: value.error || null,
    cliVersion: value.cliVersion || null,
    generatedAt: value.generatedAt || null,
    supported: value.supported || {},
  };
}

function buildState() {
  const base = supervisor
    ? supervisor.getViewState()
    : {
        settings: store ? { ...store.settings } : {},
        quota: null,
        quotaError: null,
        threads: [],
        arms: store ? store.arms() : {},
        runtime: {
          scanError: '正在初始化',
          scannedAt: null,
          binary: null,
          capabilities: null,
          activeResumeIds: [],
          startingIds: [],
          activeCount: 0,
        },
      };
  return {
    ...base,
    runtime: {
      ...base.runtime,
      capabilities: compactCapabilities(capabilities),
    },
    diagnostics: {
      capabilities: compactCapabilities(capabilities),
      appVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      userDataDir,
      logsDir,
      platform: `${process.platform} ${process.arch}`,
      codexHome: locator ? locator.home : '',
    },
    window: windowDock ? windowDock.getState() : null,
    lastNotification,
    app: {
      version: app.getVersion(),
      isDev,
      isPackaged: app.isPackaged,
    },
  };
}

function pushStateNow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!mainWindow.webContents || mainWindow.webContents.isDestroyed()) return;
  try {
    mainWindow.webContents.send('state:update', buildState());
  } catch (error) {
    logger && logger.debug('发送 UI 状态失败', error.message);
  }
}

function schedulePush() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    pushStateNow();
  }, 50);
}

function updatePowerSaveBlocker() {
  const nativeRunning = store
    ? Object.values(store.arms()).filter((arm) => arm.status === 'native-running').length
    : 0;
  const active = supervisor
    ? supervisor.active.size + supervisor.starting.size + nativeRunning
    : nativeRunning;
  const wanted = Boolean(store && store.settings.preventSleep && active > 0);
  if (wanted) {
    if (powerSaveId === null || !powerSaveBlocker.isStarted(powerSaveId)) {
      powerSaveId = powerSaveBlocker.start('prevent-app-suspension');
      logger && logger.info('阻止系统休眠已开启', { active });
    }
  } else if (powerSaveId !== null) {
    try {
      if (powerSaveBlocker.isStarted(powerSaveId)) powerSaveBlocker.stop(powerSaveId);
    } catch {}
    powerSaveId = null;
  }
}

function notifyUser(title, body) {
  const entry = { title: String(title), body: String(body), at: Date.now() };
  lastNotification = entry;
  logger && logger.info('通知', entry);
  pushStateNow();
  try {
    if (Notification.isSupported()) {
      new Notification({ title: entry.title, body: entry.body }).show();
    }
  } catch (error) {
    logger && logger.debug('系统通知不可用', error.message);
  }
}

function iconPath() {
  const ico = path.join(__dirname, '..', '..', 'assets', 'icon.ico');
  if (fs.existsSync(ico)) return ico;
  const png = path.join(__dirname, '..', '..', 'assets', 'icon.png');
  if (fs.existsSync(png)) return png;
  return null;
}

function buildTrayMenu() {
  if (!tray || !windowDock) return;
  const menu = Menu.buildFromTemplate([
    {
      label: '固定显示面板',
      type: 'checkbox',
      checked: Boolean(windowDock.manualShow),
      click: () => {
        windowDock.setManualShow(!windowDock.manualShow);
        buildTrayMenu();
      },
    },
    {
      label: '立即刷新',
      click: () => supervisor && supervisor.refresh('tray'),
    },
    {
      label: '重新检测 Codex',
      click: () => { probeCapabilities(true).catch(() => {}); },
    },
    { type: 'separator' },
    {
      label: '打开日志目录',
      click: () => shell.openPath(logsDir),
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => beginQuit(false),
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  const iconFile = iconPath();
  const image = iconFile ? nativeImage.createFromPath(iconFile) : nativeImage.createEmpty();
  tray = new Tray(image);
  tray.setToolTip('codex-TT');
  tray.on('click', () => {
    if (windowDock) {
      windowDock.toggleManualShow();
      buildTrayMenu();
    }
  });
  buildTrayMenu();
}

function applyAutoStart(enabled) {
  try {
    if (app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: process.execPath, args: [] });
    } else {
      app.setLoginItemSettings({
        openAtLogin: Boolean(enabled),
        path: process.execPath,
        args: [app.getAppPath()],
      });
    }
  } catch (error) {
    logger && logger.warn('设置开机自启失败', error.message);
  }
}

async function probeCapabilities(force) {
  if (!adapter || !locator) throw new Error('适配器尚未初始化');
  try {
    const binary = await adapter.getBinary(Boolean(force));
    capabilities = await locator.getCapabilities(binary);
    logger && logger.info('协议能力检测完成', {
      cliVersion: binary.version,
      available: capabilities.available,
      supported: capabilities.supported,
    });
    pushStateNow();
    return { binary, capabilities };
  } catch (error) {
    capabilities = {
      available: false,
      error: error.message || String(error),
      supported: {},
      generatedAt: Date.now(),
    };
    logger && logger.warn('协议能力检测失败', error.message);
    pushStateNow();
    return { binary: null, capabilities };
  }
}

async function applySettingsPatch(patch) {
  store.updateSettings(patch);
  const settings = store.settings;
  if (Object.prototype.hasOwnProperty.call(patch, 'autoStart')) {
    applyAutoStart(settings.autoStart);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'codexBinaryPath')) {
    capabilities = null;
    try { await adapter.getBinary(true); } catch {}
    probeCapabilities(false).catch(() => {});
    if (supervisor) await supervisor.refresh('settings-binary');
  } else if (supervisor) {
    await supervisor.settingsChanged();
  }
  if (windowDock) windowDock.reapply();
  updatePowerSaveBlocker();
  buildTrayMenu();
  pushStateNow();
}

function registerIpc() {
  const guard = (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('unauthorized');
    }
  };
  ipcMain.handle('state:get', (event) => {
    guard(event);
    return buildState();
  });
  ipcMain.handle('threads:refresh', async (event) => {
    guard(event);
    await (supervisor ? supervisor.refresh('ui') : Promise.resolve());
    return { ok: true };
  });
  ipcMain.handle('threads:setArm', async (event, payload) => {
    guard(event);
    if (!supervisor || !payload || typeof payload.threadId !== 'string') {
      return { ok: false, error: '无效请求' };
    }
    try {
      return await supervisor.armThread(payload.threadId, Boolean(payload.armed));
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  });
  ipcMain.handle('threads:resumeNow', async (event, payload) => {
    guard(event);
    if (!supervisor || !payload || typeof payload.threadId !== 'string') {
      return { ok: false, error: '无效请求' };
    }
    try {
      return await supervisor.resumeNow(payload.threadId);
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  });
  ipcMain.handle('threads:stop', async (event, payload) => {
    guard(event);
    if (!supervisor || !payload || typeof payload.threadId !== 'string') {
      return { ok: false, error: '无效请求' };
    }
    try {
      return await supervisor.stopThread(payload.threadId);
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  });
  ipcMain.handle('settings:update', async (event, patch) => {
    guard(event);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, error: '无效设置' };
    }
    try {
      await applySettingsPatch(patch);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  });
  ipcMain.handle('window:setCollapsed', (event, collapsed) => {
    guard(event);
    if (windowDock) windowDock.setCollapsed(Boolean(collapsed));
    pushStateNow();
    return { ok: true };
  });
  ipcMain.handle('app:openLogs', (event) => {
    guard(event);
    shell.openPath(logsDir);
    return { ok: true };
  });
  ipcMain.handle('app:diagnose', async (event) => {
    guard(event);
    const result = await probeCapabilities(true);
    if (supervisor) await supervisor.refresh('diagnose');
    return {
      ok: Boolean(result.capabilities && result.capabilities.available),
      capabilities: compactCapabilities(result.capabilities),
      binary: result.binary
        ? { path: result.binary.path, version: result.binary.version, source: result.binary.source }
        : null,
    };
  });
  ipcMain.handle('app:quit', async (event) => {
    guard(event);
    setTimeout(() => beginQuit(false), 0);
    return { ok: true };
  });
}

async function beginQuit(force) {
  if (quitting) return;
  const active = supervisor ? supervisor.active.size + supervisor.starting.size : 0;
  if (!force && active > 0) {
    if (quitPromptOpen) return;
    quitPromptOpen = true;
    const choice = dialog.showMessageBoxSync({
      type: 'warning',
      title: '仍有任务正在续跑',
      message: '退出 codex-TT 会中断正在续跑的对话。',
      detail: `当前有 ${active} 个续跑会话。已加入队列但仍在等待额度的对话会保留，下次启动时继续。`,
      buttons: ['取消', '仍然退出'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    quitPromptOpen = false;
    if (choice !== 1) return;
  }
  quitting = true;
  try {
    if (supervisor) await supervisor.shutdown();
    if (windowWatcher) windowWatcher.stop();
    if (windowDock) windowDock.destroy();
    if (tray) {
      tray.destroy();
      tray = null;
    }
    if (powerSaveId !== null) {
      try { if (powerSaveBlocker.isStarted(powerSaveId)) powerSaveBlocker.stop(powerSaveId); } catch {}
      powerSaveId = null;
    }
  } catch (error) {
    logger && logger.error('退出清理失败', error.message);
  }
  app.quit();
}

async function initialize() {
  userDataDir = app.getPath('userData');
  logsDir = path.join(userDataDir, 'logs');
  logger = new Logger(logsDir);
  logger.info('启动', { version: app.getVersion(), dev: isDev, userDataDir });
  store = new Store(path.join(userDataDir, 'state.json'), logger);
  locator = new CodexLocator({ logger, userDataDir });
  adapter = new CodexAdapter({
    locator,
    logger,
    appVersion: app.getVersion(),
    getSettings: () => store.settings,
  });
  supervisor = new Supervisor({
    adapter,
    store,
    logger,
    notify: notifyUser,
    onChange: () => {
      updatePowerSaveBlocker();
      schedulePush();
    },
  });

  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    width: EXPANDED_WIDTH,
    height: 540,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    focusable: true,
    title: 'codex-TT',
    icon: iconPath() || undefined,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: isDev,
    },
  });
  mainWindow.setAlwaysOnTop(true, 'floating');
  mainWindow.setSkipTaskbar(true);
  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());

  registerIpc();

  windowDock = new WindowDock({
    window: mainWindow,
    store,
    logger,
    onChange: () => {
      schedulePush();
    },
  });
  windowWatcher = new WindowWatcher({ logger, userDataDir, selfPid: process.pid });
  windowWatcher.on('snapshot', (snapshot) => {
    if (windowDock) windowDock.handleSnapshot(snapshot);
  });

  createTray();

  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  await mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  pushStateNow();
  windowWatcher.start();
  updatePowerSaveBlocker();
  if (process.argv.includes('--show')) {
    setTimeout(() => {
      if (windowDock) windowDock.setManualShow(true);
    }, 800);
  }

  try {
    await supervisor.start();
  } catch (error) {
    logger.error('Supervisor 启动失败', error.message);
  }
  probeCapabilities(false).catch(() => {});
}

app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  beginQuit(false);
});

app.on('window-all-closed', () => {
  // Stay alive in the tray until the user explicitly exits.
});

app.on('activate', () => {
  if (windowDock) windowDock.setManualShow(true);
});

process.on('uncaughtException', (error) => {
  if (logger) logger.error('uncaughtException', error.stack || error.message);
});
process.on('unhandledRejection', (reason) => {
  if (logger) logger.error('unhandledRejection', reason && reason.stack ? reason.stack : String(reason));
});
