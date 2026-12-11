import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// 用户实际会粘贴的格式：带尾随逗号，标准 JSON 不合法
const USER_BODY = `{
    "data": {
        "total": 0,
        "list": [
            {
                "id": 0,
            },
        ],
    },
}`;
const USER_EXPECT = { data: { total: 0, list: [{ id: 0 }] } };
const ORDER_BODY = '{"code":0,"orderId":"mock-order-1"}';
const ORDER_EXPECT = { code: 999, orderId: 'mock-order-1' };
const REMOTE_EXPECT = {
  source: 'fixed-by-extension',
  method: 'GET',
  query: 'page=1',
  body: '',
  items: [{ id: 999 }, { id: 999 }],
};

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
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apimock-e2e-'));
  let chrome = await launchChrome(profileDir, true);
  let cdp = new Cdp(chrome);

  let extensionId;
  try {
    const loaded = await cdp.send('Extensions.loadUnpacked', { path: ROOT });
    extensionId = loaded.id;
  } catch (err) {
    // 无头模式不支持时改用有头模式重试
    chrome.kill('SIGKILL');
    chrome = await launchChrome(profileDir, false);
    cdp = new Cdp(chrome);
    const loaded = await cdp.send('Extensions.loadUnpacked', { path: ROOT });
    extensionId = loaded.id;
  }
  console.log(`扩展已加载: ${extensionId}`);

  const fixtureUrl = `http://localhost:${server.port}/test/fixture.html`;
  await cdp.send('Target.createTarget', { url: fixtureUrl });

  const { targetId: panelTarget } = await cdp.send('Target.createTarget', {
    url: `chrome-extension://${extensionId}/sidepanel.html`,
  });
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId: panelTarget,
    flatten: true,
  });

  // 等扩展页真正加载完，否则 evaluate 落在导航前的初始上下文里，拿不到扩展 API
  await waitFor(async () => {
    const probe = await cdp.send(
      'Runtime.evaluate',
      { expression: "location.href.startsWith('chrome-extension://') && !!chrome.storage", returnByValue: true },
      sessionId,
    );
    return probe.result.value === true;
  });

  const setupResult = await cdp.send(
    'Runtime.evaluate',
    {
      expression: `(async () => {
        await chrome.storage.local.set({
          globalEnabled: true,
          rules: [
            {
              id: 'rule-order', enabled: true, url: '/api/order',
              matchType: 'contains', method: 'POST', status: 201,
              contentType: 'application/json', body: ${JSON.stringify(ORDER_BODY)},
              fixedFields: { code: 999 },
              delay: 0, lastHitAt: null,
            },
            {
              id: 'rule-remote', enabled: true, url: '/api/remote',
              matchType: 'contains', method: 'GET', status: 200,
              contentType: 'application/json', body: '',
              mockSource: 'remote',
              remoteUrl: ${JSON.stringify(`http://localhost:${server.port}/mock-service/users`)},
              fixedFields: { source: 'fixed-by-extension', 'items[].id': 999 },
              delay: 0, lastHitAt: null,
            },
          ],
        });

        // 走侧边栏的真实交互：粘贴带尾随逗号的 JSON 再保存
        document.getElementById('addBtn').click();
        document.getElementById('fUrl').value = '/api/user/list';
        document.getElementById('fMethod').value = 'GET';
        document.getElementById('fBody').value = ${JSON.stringify(USER_BODY)};
        document.getElementById('saveBtn').click();
        await new Promise((r) => setTimeout(r, 300));

        const { rules } = await chrome.storage.local.get('rules');
        const userRule = rules.find((r) => r.url === '/api/user/list');
        let parseError = null;
        try {
          JSON.parse(userRule.body);
        } catch (err) {
          parseError = err.message;
        }

        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => t.url && t.url.startsWith(${JSON.stringify(fixtureUrl)}));
        if (!tab) return { ok: false, error: '找不到测试标签页' };
        const attach = await chrome.runtime.sendMessage({ type: 'attachTab', tabId: tab.id });
        return { ok: attach.ok, error: attach.error, userBody: userRule.body, parseError };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  );

  const setup = setupResult.result.value;
  console.log('接管结果:', JSON.stringify({ ok: setup.ok, userBody: setup.userBody }, null, 2));
  if (!setup.ok) throw new Error(`接管标签页失败: ${setup.error}`);
  if (setup.parseError) {
    throw new Error(`保存后的响应体不是合法 JSON: ${setup.parseError}\n${setup.userBody}`);
  }
  if (JSON.stringify(JSON.parse(setup.userBody)) !== JSON.stringify(USER_EXPECT)) {
    throw new Error(`保存后的响应体内容不对:\n${setup.userBody}`);
  }

  // --- 侧边栏：点扩展图标应当直接打开右侧面板 ---
  const swTarget = (await cdp.send('Target.getTargets')).targetInfos.find(
    (t) => t.type === 'service_worker' && t.url.includes(extensionId),
  );
  if (!swTarget) throw new Error('找不到扩展的 service worker');
  const { sessionId: swSession } = await cdp.send('Target.attachToTarget', {
    targetId: swTarget.targetId,
    flatten: true,
  });
  const behavior = await cdp.send(
    'Runtime.evaluate',
    { expression: 'chrome.sidePanel.getPanelBehavior()', awaitPromise: true, returnByValue: true },
    swSession,
  );
  console.log('侧边栏行为:', JSON.stringify(behavior.result.value));
  if (!behavior.result.value?.openPanelOnActionClick) {
    throw new Error('点击图标打开侧边栏未生效');
  }

  const expected = [
    { name: 'same-get', json: USER_EXPECT },
    { name: 'cross-get', json: USER_EXPECT },
    { name: 'cross-post', json: ORDER_EXPECT },
    { name: 'remote-get', json: REMOTE_EXPECT },
  ];

  const mocked = (report) => {
    const results = report.results || [];
    const ok = expected.every((want) => {
      const got = results.find((r) => r.name === want.name);
      if (!got || !got.ok) return false;
      try {
        return JSON.stringify(JSON.parse(got.body)) === JSON.stringify(want.json);
      } catch {
        return false;
      }
    });
    const unmatched = results.find((r) => r.name === 'unmatched');
    const parsed = results.find((r) => r.name === 'json-parse');
    return ok && unmatched && unmatched.status === 404 && parsed?.ok && parsed.json?.data?.total === 0;
  };

  const hit = await waitFor(() => server.reports.find(mocked) || null).catch((err) => {
    const last = server.reports[server.reports.length - 1];
    console.error('最后一轮结果:', JSON.stringify(last, null, 2));
    throw err;
  });

  console.log('\n最终一轮结果:');
  for (const result of hit.results) {
    console.log(`  ${result.name}: status=${result.status} body=${result.body}`);
  }

  // --- 总开关关闭后，mock 应当失效，请求走真实网络 ---
  await cdp.send(
    'Runtime.evaluate',
    { expression: "chrome.storage.local.set({ globalEnabled: false })" },
    sessionId,
  );
  const off = await waitFor(
    () => server.reports.find((r) => r.results?.find((x) => x.name === 'same-get')?.status === 404) || null,
  );
  const offSame = off.results.find((r) => r.name === 'same-get');
  console.log(`\n总开关关闭后 same-get: status=${offSame.status} body=${offSame.body}`);
  if (offSame.status !== 404) {
    throw new Error('总开关关闭后 mock 仍然生效');
  }
  await cdp.send(
    'Runtime.evaluate',
    { expression: "chrome.storage.local.set({ globalEnabled: true })" },
    sessionId,
  );

  // --- 命中时间应当被回写（侧边栏上显示「最近命中」）
  const hits = await cdp.send(
    'Runtime.evaluate',
    {
      expression: `(async () => {
        const { rules } = await chrome.storage.local.get('rules');
        return rules.map((r) => ({ id: r.id, url: r.url, lastHitAt: r.lastHitAt }));
      })()`,
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  );
  const hitInfo = hits.result.value;
  console.log('\n命中时间:', JSON.stringify(hitInfo));
  for (const url of ['/api/user/list', '/api/order', '/api/remote']) {
    const rule = hitInfo.find((r) => r.url === url);
    if (!rule?.lastHitAt) throw new Error(`规则 ${url} 没有回写命中时间`);
  }

  // --- 侧边栏界面检查：规则渲染 + 新增规则 ---
  await waitFor(async () => {
    const probe = await cdp.send(
      'Runtime.evaluate',
      { expression: "document.querySelectorAll('.rule').length", returnByValue: true },
      sessionId,
    );
    return probe.result.value === 3;
  });

  const ui = await cdp.send(
    'Runtime.evaluate',
    {
      expression: `(async () => {
        // 远程 Mock 地址填得不对时应当拒绝保存
        document.getElementById('addBtn').click();
        document.getElementById('fSource').value = 'remote';
        document.getElementById('fSource').dispatchEvent(new Event('change'));
        document.getElementById('fUrl').value = '/api/ui-bad';
        document.getElementById('fRemoteUrl').value = 'not-a-url';
        document.getElementById('saveBtn').click();
        await new Promise((r) => setTimeout(r, 300));
        const badHint = document.getElementById('remoteHint').textContent;
        const badSaved = (await chrome.storage.local.get('rules')).rules.some(
          (r) => r.url === '/api/ui-bad',
        );
        document.getElementById('cancelBtn').click();

        document.getElementById('addBtn').click();
        document.getElementById('fUrl').value = '/api/ui-added';
        document.getElementById('fMethod').value = 'PUT';
        document.getElementById('fBody').value = '{"ok":1}';
        document.getElementById('fFixed').value = '{"ok":"fixed"}';
        document.getElementById('saveBtn').click();
        await new Promise((r) => setTimeout(r, 300));

        document.getElementById('addBtn').click();
        document.getElementById('fSource').value = 'remote';
        document.getElementById('fSource').dispatchEvent(new Event('change'));
        const staticHidden = document.getElementById('staticFields').classList.contains('hidden');
        const remoteShown = !document.getElementById('remoteFields').classList.contains('hidden');
        document.getElementById('fUrl').value = '/api/ui-remote';
        document.getElementById('fRemoteUrl').value = 'http://127.0.0.1:4523/m1/0000000-0-default/x';
        document.getElementById('saveBtn').click();
        await new Promise((r) => setTimeout(r, 300));

        const { rules } = await chrome.storage.local.get('rules');
        const tabs = await chrome.tabs.query({});
        const fixtureTab = tabs.find((t) => t.url && t.url.startsWith(${JSON.stringify(fixtureUrl)}));
        const state = await chrome.runtime.sendMessage({ type: 'getState' });
        return {
          rendered: document.querySelectorAll('.rule').length,
          stored: rules.length,
          added: rules.find((r) => r.url === '/api/ui-added'),
          remoteRule: rules.find((r) => r.url === '/api/ui-remote'),
          sourceTags: [...document.querySelectorAll('.source-tag')].map((el) => el.textContent),
          staticHidden,
          remoteShown,
          badHint,
          badSaved,
          tabUrl: document.getElementById('tabUrl').textContent,
          tabState: document.getElementById('tabState').textContent,
          attachedTabs: state.attachedTabs,
          fixtureTabId: fixtureTab ? fixtureTab.id : null,
          editorHidden: document.getElementById('editor').classList.contains('hidden'),
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  );

  const uiResult = ui.result.value;
  console.log('\n侧边栏界面检查:', JSON.stringify(uiResult, null, 2));
  if (uiResult.rendered !== 5 || uiResult.stored !== 5) {
    throw new Error('侧边栏规则列表渲染或保存不符合预期');
  }
  if (uiResult.added?.url !== '/api/ui-added' || uiResult.added?.method !== 'PUT') {
    throw new Error('侧边栏新增的规则内容不对');
  }
  if (JSON.stringify(uiResult.added?.fixedFields) !== JSON.stringify({ ok: 'fixed' })) {
    throw new Error('侧边栏新增的规则没有保存固定字段');
  }
  if (
    uiResult.remoteRule?.mockSource !== 'remote' ||
    uiResult.remoteRule?.remoteUrl !== 'http://127.0.0.1:4523/m1/0000000-0-default/x'
  ) {
    throw new Error('侧边栏新增的远程 Mock 规则内容不对');
  }
  if (!uiResult.staticHidden || !uiResult.remoteShown) {
    throw new Error('切到远程 Mock 来源后静态字段应当隐藏、地址框应当显示');
  }
  if (!uiResult.badHint || uiResult.badSaved) {
    throw new Error('远程 Mock 地址不合法时应当拒绝保存');
  }
  if (!uiResult.sourceTags.includes('远程') || !uiResult.sourceTags.includes('静态')) {
    throw new Error('规则列表没有显示来源标签');
  }
  if (!uiResult.tabUrl) {
    throw new Error('侧边栏没有显示当前标签页地址');
  }
  // 侧边栏是被当作普通标签页打开的，活跃标签就是它自己，所以接管状态要看后台的真实状态
  if (!uiResult.attachedTabs?.includes(uiResult.fixtureTabId)) {
    throw new Error(
      `后台接管状态不对: attachedTabs=${JSON.stringify(uiResult.attachedTabs)} fixtureTabId=${uiResult.fixtureTabId}`,
    );
  }

  // --- 最近请求：记录真实请求 + 一键加精确匹配的规则 ---
  const recent = await cdp.send(
    'Runtime.evaluate',
    {
      expression: `(async () => {
        await new Promise((r) => setTimeout(r, 800));
        const { recentRequests } = await chrome.storage.session.get('recentRequests');
        const list = recentRequests || [];

        // 找到未命中规则、走了真实网络的那条
        const target = list.find((r) => r.url.includes('/api/unknown'));
        // 以及命中规则、被 mock 掉的那条
        const mocked = list.find(
          (r) => r.url.includes('/api/user/list') && !r.url.includes('127.0.0.1'),
        );
        const item = [...document.querySelectorAll('.recent-item')].find(
          (li) => li.querySelector('.recent-url').textContent.includes('/api/unknown'),
        );
        const btn = item && item.querySelector('button[data-act="add"]');
        if (btn) btn.click();
        await new Promise((r) => setTimeout(r, 300));

        const { rules } = await chrome.storage.local.get('rules');
        const added = rules.find((r) => r.url === (target && target.url));

        return {
          stored: list.length,
          urls: list.map((r) => r.url),
          rendered: document.querySelectorAll('.recent-item').length,
          count: document.getElementById('recentCount').textContent,
          target: target
            ? { url: target.url, method: target.method, status: target.status, body: target.body, mocked: target.mocked, pageUrl: target.pageUrl }
            : null,
          mocked: mocked
            ? { url: mocked.url, status: mocked.status, body: mocked.body, mocked: mocked.mocked }
            : null,
          added: added
            ? {
                url: added.url,
                matchType: added.matchType,
                method: added.method,
                status: added.status,
                body: added.body,
                mockSource: added.mockSource,
              }
            : null,
          hint: document.getElementById('recentHint').textContent,
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  );

  const recentResult = recent.result.value;
  console.log('\n最近请求检查:', JSON.stringify(recentResult, null, 2));
  if (!recentResult.stored || recentResult.stored > 20) {
    throw new Error(`最近请求条数不对: ${recentResult.stored}`);
  }
  if (recentResult.rendered !== recentResult.stored) {
    throw new Error('侧边栏没有渲染出最近请求');
  }
  if (!recentResult.target) {
    throw new Error('没有记录到未命中规则的请求');
  }
  if (recentResult.target.status !== 404 || !String(recentResult.target.body).includes('not found')) {
    throw new Error(`记录到的响应体不对: ${JSON.stringify(recentResult.target)}`);
  }
  if (recentResult.target.mocked) {
    throw new Error('走了真实网络的请求不该标记成已 mock');
  }
  if (!recentResult.mocked || recentResult.mocked.mocked !== true) {
    throw new Error(`命中规则的请求没有标记成已 mock: ${JSON.stringify(recentResult.mocked)}`);
  }
  if (!String(recentResult.mocked.body).includes('total')) {
    throw new Error(`mock 掉的请求没有记录到 mock 数据: ${recentResult.mocked.body}`);
  }
  if (!recentResult.added) {
    throw new Error('点「加规则」没有生成规则');
  }
  if (recentResult.added.matchType !== 'exact') {
    throw new Error(`生成的规则匹配方式不是精确: ${recentResult.added.matchType}`);
  }
  if (recentResult.added.method !== 'GET' || recentResult.added.status !== 404) {
    throw new Error(`生成的规则方法或状态码不对: ${JSON.stringify(recentResult.added)}`);
  }
  if (!String(recentResult.added.body).includes('not found')) {
    throw new Error(`生成的规则没有带上真实响应体: ${recentResult.added.body}`);
  }

  console.log('\nE2E 通过 ✓');

  chrome.kill('SIGKILL');
  server.close();
  try {
    fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Chrome 可能还在写临时目录，忽略
  }
}

run().catch((err) => {
  console.error('E2E 失败:', err.message);
  process.exit(1);
});
