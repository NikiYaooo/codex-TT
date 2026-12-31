#!/usr/bin/env node
'use strict';

/**
 * Ensure the Electron runtime binary exists. The mirror can be overridden with
 * ELECTRON_MIRROR; the default mirror is friendlier to networks where GitHub
 * release downloads are unreliable.
 */

const { spawnSync } = require('child_process');

const env = { ...process.env };
if (!env.ELECTRON_MIRROR) env.ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';

const installScript = require.resolve('electron/install.js');
const result = spawnSync(process.execPath, [installScript], {
  stdio: 'inherit',
  env,
});
process.exit(result.status === null ? 1 : result.status);
