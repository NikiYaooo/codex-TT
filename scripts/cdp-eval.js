#!/usr/bin/env node
/**
 * Development helper: evaluate JS in the running assistant window via the
 * Chromium DevTools Protocol. Start the app with
 *   electron . --dev --show --remote-debugging-port=9222
 *
 * Usage:
 *   node scripts/cdp-eval.js "document.title"
 *   node scripts/cdp-eval.js "document.title" docs/preview.png
 */

const fs = require('fs');
const path = require('path');

const PORT = process.env.CDP_PORT || '9222';
const expression = process.argv[2] || 'document.title';
const screenshotPath = process.argv[3] || '';

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === 'page' && /codex-TT/.test(item.title || ''));
  if (!target) throw new Error('assistant page target not found');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;
  ws.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    }
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('websocket connection failed')), { once: true });
  });

  const send = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || JSON.stringify(result.exceptionDetails));
  }
  const value = result.result ? result.result.value : undefined;
  if (typeof value === 'string') console.log(value);
  else console.log(JSON.stringify(value, null, 2));

  if (screenshotPath) {
    const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const absolute = path.resolve(screenshotPath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, Buffer.from(shot.data, 'base64'));
    console.log(`screenshot: ${absolute}`);
  }
  ws.close();
}

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  process.exit(1);
});
