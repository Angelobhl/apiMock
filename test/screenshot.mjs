import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = path.join(ROOT, 'test', 'sidepanel-preview.png');

const RULES = [
  {
    id: 'r1', enabled: true, url: '/api/video/list',
    matchType: 'contains', method: 'POST', status: 200,
    contentType: 'application/json', body: '{"code":0}', delay: 0, lastHitAt: Date.now() - 42000,
  },
  {
    id: 'r2', enabled: true, url: 'https://dev.example.com/api/user/detail',
    matchType: 'exact', method: 'GET', status: 500,
    contentType: 'application/json', body: '{"code":500}', delay: 0, lastHitAt: null,
  },
  {
    id: 'r3', enabled: false, url: '^https://.*\\.example\\.com/api/v\\d+/.*$',
    matchType: 'regex', method: 'ALL', status: 200,
    contentType: 'text/plain', body: 'ok', delay: 0, lastHitAt: null,
  },
  {
    id: 'r4', enabled: true, url: '/api/order/list',
    matchType: 'contains', method: 'GET', status: 200,
    contentType: 'application/json', body: '', mockSource: 'remote',
    remoteUrl: 'http://127.0.0.1:4523/m1/0000000-0-default/api/order/list',
    delay: 0, lastHitAt: Date.now() - 8000,
  },
];

const TRAILING_COMMA_SAMPLE = `{
    "data": {
        "total": 0,
        "list": [
            {
                "id": 0,
            },
        ],
    },
}`;

const RECENT = [
  {
    id: 'q1', tabId: 1, pageUrl: 'http://localhost:8080/demo/admin',
    url: 'http://localhost:8080/api/video/list?page=1&size=20',
    method: 'POST', status: 200, contentType: 'application/json',
    body: '{"code":0}', mocked: false, at: Date.now() - 3000,
  },
  {
    id: 'q2', tabId: 1, pageUrl: 'http://localhost:8080/demo/admin',
    url: 'http://localhost:8080/api/user/info',
    method: 'GET', status: 200, contentType: 'application/json',
    body: '{"code":0}', mocked: true, at: Date.now() - 12000,
  },
  {
    id: 'q3', tabId: 1, pageUrl: 'http://localhost:8080/demo/admin',
    url: 'http://localhost:8080/api/order/list',
    method: 'GET', status: 500, contentType: 'text/plain',
    body: 'oops', mocked: false, at: Date.now() - 25000,
  },
];

class Cdp {
  #child; #id = 0; #pending = new Map(); #buffer = '';
  constructor(child) {
    this.#child = child;
    child.stdio[4].on('data', (chunk) => this.#onData(chunk));
  }
  #onData(chunk) {
    this.#buffer += chunk.toString('utf8');
    let index;
    while ((index = this.#buffer.indexOf('\0')) !== -1) {
      const raw = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      if (!raw.trim()) continue;
      const message = JSON.parse(raw);
      const pending = this.#pending.get(message.id);
      if (!pending) continue;
      this.#pending.delete(message.id);
      message.error ? pending.reject(new Error(message.error.message)) : pending.resolve(message.result);
    }
  }
  send(method, params = {}, sessionId) {
    const id = ++this.#id;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#child.stdio[3].write(JSON.stringify(message) + '\0');
    });
  }
}

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apimock-shot-'));
const chrome = spawn(
  CHROME,
  ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profileDir}`, '--no-first-run',
   '--enable-unsafe-extension-debugging', 'about:blank'],
  { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] },
);
const cdp = new Cdp(chrome);

const { id: extensionId } = await cdp.send('Extensions.loadUnpacked', { path: ROOT });
const { targetId } = await cdp.send('Target.createTarget', {
  url: `chrome-extension://${extensionId}/sidepanel.html`,
});
const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

for (let i = 0; i < 40; i++) {
  const probe = await cdp.send(
    'Runtime.evaluate',
    { expression: "location.href.startsWith('chrome-extension://') && !!chrome.storage", returnByValue: true },
    sessionId,
  );
  if (probe.result.value === true) break;
  await new Promise((r) => setTimeout(r, 200));
}

await cdp.send(
  'Runtime.evaluate',
  {
    expression: `chrome.storage.local.set({ globalEnabled: true, rules: ${JSON.stringify(RULES)} })`,
    awaitPromise: true,
  },
  sessionId,
);

// 等侧边栏把规则画出来，说明它已经初始化完、监听了存储变化
for (let i = 0; i < 40; i++) {
  const probe = await cdp.send(
    'Runtime.evaluate',
    { expression: "document.querySelectorAll('.rule').length", returnByValue: true },
    sessionId,
  );
  if (probe.result.value === RULES.length) break;
  await new Promise((r) => setTimeout(r, 200));
}

await cdp.send(
  'Runtime.evaluate',
  {
    expression: `chrome.storage.session.set({ recentRequests: ${JSON.stringify(RECENT)} })`,
    awaitPromise: true,
  },
  sessionId,
);
await new Promise((r) => setTimeout(r, 500));

await cdp.send(
  'Emulation.setDeviceMetricsOverride',
  { width: 360, height: 760, deviceScaleFactor: 2, mobile: false },
  sessionId,
);
const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
console.log('已生成', OUT);

await cdp.send(
  'Runtime.evaluate',
  {
    expression: `(() => {
      document.getElementById('addBtn').click();
      document.getElementById('fUrl').value = '/api/video/list';
      document.getElementById('fMethod').value = 'POST';
      document.getElementById('fBody').value = ${JSON.stringify(TRAILING_COMMA_SAMPLE)};
      document.getElementById('fBody').dispatchEvent(new Event('input'));
      document.getElementById('editor').scrollIntoView();
    })()`,
  },
  sessionId,
);
await new Promise((r) => setTimeout(r, 300));
const editorShot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
fs.writeFileSync(
  OUT.replace('sidepanel-preview.png', 'sidepanel-editor-preview.png'),
  Buffer.from(editorShot.data, 'base64'),
);
console.log('已生成 编辑表单预览');

await cdp.send(
  'Runtime.evaluate',
  {
    expression: `(() => {
      document.getElementById('fSource').value = 'remote';
      document.getElementById('fSource').dispatchEvent(new Event('change'));
      document.getElementById('fRemoteUrl').value = 'http://127.0.0.1:4523/m1/0000000-0-default/api/order/list';
      document.getElementById('editor').scrollIntoView();
    })()`,
  },
  sessionId,
);
await new Promise((r) => setTimeout(r, 300));
const remoteShot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
fs.writeFileSync(
  OUT.replace('sidepanel-preview.png', 'sidepanel-remote-preview.png'),
  Buffer.from(remoteShot.data, 'base64'),
);
console.log('已生成 远程 Mock 来源预览');

await cdp.send(
  'Runtime.evaluate',
  {
    expression: `(() => {
      document.getElementById('fixedBox').open = true;
      document.getElementById('fFixed').value = '{\\n  "data.total": 1,\\n  "data.list[].id": 10001\\n}';
      document.getElementById('fFixed').dispatchEvent(new Event('input'));
      document.getElementById('editor').scrollIntoView();
    })()`,
  },
  sessionId,
);
await new Promise((r) => setTimeout(r, 300));
const fixedShot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
fs.writeFileSync(
  OUT.replace('sidepanel-preview.png', 'sidepanel-fixed-preview.png'),
  Buffer.from(fixedShot.data, 'base64'),
);
console.log('已生成 固定字段预览');

chrome.kill('SIGKILL');
try {
  fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 });
} catch {
  // Chrome 可能还在写临时目录，忽略
}
