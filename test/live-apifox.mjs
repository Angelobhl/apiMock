// 真实 Apifox 本地 mock 服务联调验证：需要 Apifox 桌面端在运行（默认 127.0.0.1:4523）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const APIFOX_URL = process.env.APIFOX_URL || 'http://127.0.0.1:4523/m1/0000000-0-default/api/order/list';

class Cdp {
  #child;
  #id = 0;
  #pending = new Map();
  #buffer = '';

  constructor(child) {
    this.#child = child;
    child.stdio[4].on('data', (chunk) => this.#onData(chunk));
    child.stderr.on('data', (data) => {
      if (process.env.CHROME_LOG) process.stderr.write(data);
    });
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
      if (message.error) {
        pending.reject(new Error(`${message.error.message} ${message.error.data ?? ''}`.trim()));
      } else {
        pending.resolve(message.result);
      }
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

function waitFor(predicate, timeout = 30000, interval = 200) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeout;
    const tick = async () => {
      const value = await predicate();
      if (value) return resolve(value);
      if (Date.now() > deadline) return reject(new Error('等待超时'));
      setTimeout(tick, interval);
    };
    tick();
  });
}

async function launchChrome(profileDir, headless) {
  const args = [
    '--remote-debugging-pipe',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--enable-unsafe-extension-debugging',
    'about:blank',
  ];
  if (headless) args.unshift('--headless=new');
  return spawn(CHROME, args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
}

async function run() {
  const server = await startServer();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apimock-apifox-'));
  let chrome = await launchChrome(profileDir, true);
  let cdp = new Cdp(chrome);

  let extensionId;
  try {
    extensionId = (await cdp.send('Extensions.loadUnpacked', { path: ROOT })).id;
  } catch {
    chrome.kill('SIGKILL');
    chrome = await launchChrome(profileDir, false);
    cdp = new Cdp(chrome);
    extensionId = (await cdp.send('Extensions.loadUnpacked', { path: ROOT })).id;
  }

  const fixtureUrl = `http://localhost:${server.port}/test/fixture.html`;
  await cdp.send('Target.createTarget', { url: fixtureUrl });

  const { targetId: panelTarget } = await cdp.send('Target.createTarget', {
    url: `chrome-extension://${extensionId}/sidepanel.html`,
  });
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId: panelTarget,
    flatten: true,
  });
  await waitFor(async () => {
    const probe = await cdp.send(
      'Runtime.evaluate',
      { expression: "location.href.startsWith('chrome-extension://') && !!chrome.storage", returnByValue: true },
      sessionId,
    );
    return probe.result.value === true;
  });

  const setup = await cdp.send(
    'Runtime.evaluate',
    {
      expression: `(async () => {
        await chrome.storage.local.set({
          globalEnabled: true,
          rules: [{
            id: 'rule-apifox', enabled: true, url: '/api/user/list',
            matchType: 'contains', method: 'GET', status: 200,
            contentType: 'application/json', body: '',
            mockSource: 'remote', remoteUrl: ${JSON.stringify(APIFOX_URL)},
            fixedFields: { 'data.total': 1, 'data.list[].id': 10001 },
            delay: 0, lastHitAt: null,
          }],
        });
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => t.url && t.url.startsWith(${JSON.stringify(fixtureUrl)}));
        return chrome.runtime.sendMessage({ type: 'attachTab', tabId: tab.id });
      })()`,
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  );
  if (!setup.result.value?.ok) throw new Error(`接管失败: ${setup.result.value?.error}`);

  const report = await waitFor(
    () => server.reports.find((r) => r.results?.some((x) => x.name === 'same-get' && x.body?.includes('"list"'))) || null,
  ).catch((err) => {
    console.error('最后一轮结果:', JSON.stringify(server.reports[server.reports.length - 1], null, 2));
    throw err;
  });

  const sameGet = report.results.find((r) => r.name === 'same-get');
  console.log('Apifox mock 地址:', APIFOX_URL);
  console.log('页面拿到的响应:', sameGet.body.slice(0, 200));

  const parsed = JSON.parse(sameGet.body);
  if (parsed.data.total !== 1) throw new Error('固定字段 data.total 没生效');
  const ids = parsed.data.list.map((item) => item.id);
  if (!ids.length || ids.some((id) => id !== 10001)) {
    throw new Error(`固定字段 data.list[].id 没生效: ${JSON.stringify(ids)}`);
  }
  console.log('固定字段生效:', JSON.stringify({ total: parsed.data.total, ids: ids.slice(0, 3) }));
  console.log('\n真实 Apifox 联调通过 ✓');

  chrome.kill('SIGKILL');
  server.close();
  fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 });
}

run().catch((err) => {
  console.error('验证失败:', err.message);
  process.exit(1);
});
