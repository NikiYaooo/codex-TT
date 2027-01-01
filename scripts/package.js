#!/usr/bin/env node
/**
 * Build a portable Windows folder without relying on an external packager.
 *
 * Electron is copied from node_modules/electron/dist and the application is
 * placed in resources/app. No native install step is needed on the target PC.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const electronDir = path.join(root, 'node_modules', 'electron', 'dist');
const electronExe = path.join(electronDir, 'electron.exe');
const outDir = path.join(root, 'dist', 'codex-TT-win32-x64');
const exeName = 'codex-TT.exe';
const appDir = path.join(outDir, 'resources', 'app');

if (!fs.existsSync(electronExe)) {
  console.error('Electron is not installed. Run `pnpm install` first.');
  process.exit(1);
}

console.log(`Building ${outDir}`);
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
fs.cpSync(electronDir, outDir, { recursive: true });

const oldExe = path.join(outDir, 'electron.exe');
const newExe = path.join(outDir, exeName);
if (fs.existsSync(newExe)) fs.rmSync(newExe, { force: true });
fs.renameSync(oldExe, newExe);

fs.mkdirSync(appDir, { recursive: true });
for (const name of ['src', 'assets']) {
  fs.cpSync(path.join(root, name), path.join(appDir, name), { recursive: true });
}
for (const name of ['README.md', 'LICENSE']) {
  const source = path.join(root, name);
  if (fs.existsSync(source)) fs.copyFileSync(source, path.join(appDir, name));
}
for (const name of ['README.md', 'README.en.md', 'LICENSE']) {
  const source = path.join(root, name);
  if (fs.existsSync(source)) fs.copyFileSync(source, path.join(outDir, name));
}
for (const dir of [appDir, outDir]) {
  const docs = path.join(root, 'docs');
  if (fs.existsSync(docs)) {
    fs.cpSync(docs, path.join(dir, 'docs'), { recursive: true });
  }
}

const originalPackage = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const packagedPackage = {
  name: originalPackage.name,
  productName: originalPackage.productName,
  version: originalPackage.version,
  private: true,
  description: originalPackage.description,
  main: originalPackage.main,
  author: originalPackage.author,
  license: originalPackage.license,
};
fs.writeFileSync(
  path.join(appDir, 'package.json'),
  `${JSON.stringify(packagedPackage, null, 2)}\n`,
  'utf8',
);

// The default Electron demo app is not used when resources/app exists.
const defaultApp = path.join(outDir, 'resources', 'default_app.asar');
if (fs.existsSync(defaultApp)) fs.rmSync(defaultApp, { force: true });

console.log(`Done: ${newExe}`);
