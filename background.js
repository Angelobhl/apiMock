import { matchRule } from './matcher.js';
import { applyFixedFields } from './fixed-fields.js';
import { RECENT_LIMIT, upsertRecord } from './request-log.js';

const PROTOCOL = '1.3';
const ATTACHED_KEY = 'attachedTabs';
const RECENT_KEY = 'recentRequests';
const MAX_BODY_CHARS = 64 * 1024;

// 预检请求必须被拦到，否则「mock 一个服务器上还不存在的跨域接口」会因为 CORS 预检失败而永远发不出去
// Chrome 的过滤条件不认 Preflight 类型，只能全部拦下来
const FETCH_PATTERNS = [{ urlPattern: '*', requestStage: 'Request' }];

const cachePromise = (async () => {
  const local = await chrome.storage.local.get(['rules', 'globalEnabled']);
  const session = await chrome.storage.session.get([ATTACHED_KEY, RECENT_KEY]);
  return {
    rules: Array.isArray(local.rules) ? local.rules : [],
    globalEnabled: local.globalEnabled !== false,
    attachedTabs: new Set(session[ATTACHED_KEY] || []),
    recent: Array.isArray(session[RECENT_KEY]) ? session[RECENT_KEY] : [],
  };
})();

const tabErrors = new Map();
const lastHitWrite = new Map();
// tabId -> 页面地址，用来标出请求是从哪个页面发出的
const tabUrls = new Map();
// Network.requestId -> 请求信息，等响应体到齐后一次性写进存储
const pendingRequests = new Map();

chrome.storage.onChanged.addListener(async (changes, area) => {
  const cache = await cachePromise;
  if (area === 'local') {
    if (changes.rules) cache.rules = changes.rules.newValue || [];
    if (changes.globalEnabled) cache.globalEnabled = changes.globalEnabled.newValue !== false;
    return;
  }
  if (area === 'session' && changes[RECENT_KEY]) {
    cache.recent = Array.isArray(changes[RECENT_KEY].newValue) ? changes[RECENT_KEY].newValue : [];
  }
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId == null) return;
  if (method === 'Fetch.requestPaused') {
    handlePaused(source, params).catch((err) => {
      console.warn('[apiMock] 处理拦截请求失败:', err);
    });
    return;
  }
  // 记录请求走 Network 域：响应体只有它拿得到
  if (method === 'Network.requestWillBeSent') {
    handleRequestWillBeSent(source, params);
    return;
  }
  if (method === 'Network.responseReceived') {
    handleResponseReceived(source, params);
    return;
  }
  if (method === 'Network.loadingFinished') {
    handleLoadingFinished(source, params).catch((err) => {
      console.warn('[apiMock] 记录请求失败:', err);
    });
    return;
  }
  if (method === 'Network.loadingFailed') {
    handleLoadingFailed(source, params).catch(() => {});
  }
});

chrome.debugger.onDetach.addListener(async (source) => {
  if (source.tabId == null) return;
  // 取消接管后马上又接管时，这个事件可能是上一次 detach 的延迟通知，忽略仍然连着的标签页
  const targets = await chrome.debugger.getTargets().catch(() => []);
  if (targets.some((t) => t.tabId === source.tabId && t.attached)) return;
  const cache = await cachePromise;
  cache.attachedTabs.delete(source.tabId);
  await persistAttached(cache);
  await setBadge(source.tabId, false);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab && tab.url) tabUrls.set(tabId, tab.url);
  if (changeInfo.status !== 'loading') return;
  reattachIfNeeded(tabId).catch(() => {});
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  tabUrls.delete(tabId);
  const cache = await cachePromise;
  if (!cache.attachedTabs.delete(tabId)) return;
  await persistAttached(cache);
});

chrome.runtime.onInstalled.addListener(() => {
  // 点击扩展图标直接打开右侧侧边栏
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message).then(sendResponse, (err) => {
    sendResponse({ ok: false, error: String((err && err.message) || err) });
  });
  return true;
});

async function handleMessage(message) {
  switch (message && message.type) {
    case 'getState':
      return getState();
    case 'attachTab':
      return attachTab(message.tabId);
    case 'detachTab':
      return detachTab(message.tabId);
    case 'clearRecent':
      return clearRecent();
    default:
      return { ok: false, error: '未知消息类型' };
  }
}

async function clearRecent() {
  const cache = await cachePromise;
  cache.recent = [];
  await chrome.storage.session.set({ [RECENT_KEY]: [] });
  return { ok: true };
}

async function getState() {
  const cache = await cachePromise;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return {
    ok: true,
    rules: cache.rules,
    globalEnabled: cache.globalEnabled,
    attachedTabs: [...cache.attachedTabs],
    currentTab: tab
      ? { id: tab.id, url: tab.url || '', title: tab.title || '', attached: cache.attachedTabs.has(tab.id) }
      : null,
    tabErrors: Object.fromEntries(tabErrors),
  };
}

async function attachTab(tabId) {
  const cache = await cachePromise;
  if (tabId == null) return { ok: false, error: '无效的标签页' };
  if (cache.attachedTabs.has(tabId)) {
    tabErrors.delete(tabId);
    return { ok: true, attached: true };
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && tab.url) tabUrls.set(tabId, tab.url);
  try {
    await chrome.debugger.attach({ tabId }, PROTOCOL);
    await enableFetch(tabId);
  } catch (err) {
    await chrome.debugger.detach({ tabId }).catch(() => {});
    const error = String((err && err.message) || err);
    tabErrors.set(tabId, error);
    return { ok: false, error };
  }

  try {
    cache.attachedTabs.add(tabId);
    tabErrors.delete(tabId);
    await persistAttached(cache);
    await setBadge(tabId, true);
    return { ok: true, attached: true };
  } catch (err) {
    const error = String((err && err.message) || err);
    tabErrors.set(tabId, error);
    return { ok: false, error };
  }
}

async function detachTab(tabId) {
  const cache = await cachePromise;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // 已经断开，忽略
  }
  cache.attachedTabs.delete(tabId);
  tabErrors.delete(tabId);
  await persistAttached(cache);
  await setBadge(tabId, false);
  return { ok: true, attached: false };
}

async function reattachIfNeeded(tabId) {
  const cache = await cachePromise;
  if (!cache.attachedTabs.has(tabId)) return;
  const targets = await chrome.debugger.getTargets();
  const alive = targets.some((t) => t.tabId === tabId && t.attached);
  if (alive) {
    await enableFetch(tabId).catch(() => {});
    return;
  }
  const result = await attachTab(tabId);
  if (!result.ok) tabErrors.set(tabId, result.error);
}

async function enableFetch(tabId) {
  // Network 域用来记请求、取响应体，Fetch 域用来拦截并伪造响应
  await chrome.debugger.sendCommand({ tabId }, 'Network.enable', {}).catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, 'Fetch.enable', { patterns: FETCH_PATTERNS });
}

async function persistAttached(cache) {
  await chrome.storage.session.set({ [ATTACHED_KEY]: [...cache.attachedTabs] });
}

async function setBadge(tabId, on) {
  try {
    await chrome.action.setBadgeText({ tabId, text: on ? 'MOCK' : '' });
    if (on) await chrome.action.setBadgeBackgroundColor({ tabId, color: '#2f9e44' });
  } catch {
    // 标签页可能已关闭
  }
}

async function handlePaused(source, params) {
  const tabId = source.tabId;
  const { requestId, request } = params;
  const cache = await cachePromise;
  const method = String((request && request.method) || 'GET').toUpperCase();
  const url = (request && request.url) || '';

  const rule = cache.globalEnabled ? matchRule(cache.rules, { url, method }) : null;

  // 预检请求：放行 CORS 校验，让真正的请求继续走并被 mock
  if (method === 'OPTIONS' && (!rule || rule.method !== 'OPTIONS')) {
    await fulfill(tabId, requestId, { status: 204, headers: preflightHeaders(request) });
    return;
  }

  if (!rule) {
    await continueRequest(tabId, requestId);
    return;
  }

  if (rule.delay > 0) await sleep(rule.delay);

  // mock 出来的响应直接就是最终数据，记一条带 mock 标记的
  const id = `${tabId}:${params.networkId || requestId}`;

  if (rule.mockSource === 'remote') {
    const result = await fulfillFromRemote(tabId, requestId, rule, request);
    await recordRequest(tabId, tabUrls.get(tabId) || '', {
      id,
      url,
      method,
      status: result.status,
      contentType: result.contentType,
      body: result.body,
      mocked: true,
      at: Date.now(),
    });
    recordHit(rule);
    return;
  }

  const status = Number(rule.status) || 200;
  const contentType = rule.contentType || 'application/json';
  const body = applyFixedFields(rule.body ?? '', rule.fixedFields);
  await fulfill(tabId, requestId, {
    status,
    headers: mockHeaders(rule, request),
    // HEAD 响应不能带 body
    body: method === 'HEAD' ? undefined : body,
  });
  await recordRequest(tabId, tabUrls.get(tabId) || '', {
    id,
    url,
    method,
    status,
    contentType,
    body: method === 'HEAD' ? '' : body,
    mocked: true,
    at: Date.now(),
  });
  recordHit(rule);
}

function isApiType(type) {
  return type === 'XHR' || type === 'Fetch' || !type;
}

// 请求发出：先记下方法和地址，响应到了再补状态码和响应体
function handleRequestWillBeSent(source, params) {
  if (!isApiType(params.type)) return;
  if (pendingRequests.size > 200) pendingRequests.clear();
  const request = params.request || {};
  pendingRequests.set(`${source.tabId}:${params.requestId}`, {
    tabId: source.tabId,
    pageUrl: tabUrls.get(source.tabId) || '',
    url: request.url || '',
    method: String(request.method || 'GET').toUpperCase(),
    at: Date.now(),
  });
}

function handleResponseReceived(source, params) {
  if (!isApiType(params.type)) return;
  const item = pendingRequests.get(`${source.tabId}:${params.requestId}`);
  if (!item) return;
  const response = params.response || {};
  const headers = response.headers || {};
  item.status = response.status || 0;
  item.contentType = headers['content-type'] || headers['Content-Type'] || response.mimeType || '';
}

// 响应体到齐：取回响应体，写一条完整记录
async function handleLoadingFinished(source, params) {
  const key = `${source.tabId}:${params.requestId}`;
  const item = pendingRequests.get(key);
  if (!item) return;
  pendingRequests.delete(key);

  const body = await readResponseBody(source.tabId, params.requestId);
  const patch = {
    id: key,
    url: item.url,
    method: item.method,
    status: item.status || 0,
    contentType: item.contentType || '',
    at: item.at,
  };
  if (body.text !== null) patch.body = body.text;
  if (body.omitted) patch.bodyOmitted = true;
  await recordRequest(item.tabId, item.pageUrl, patch);
}

// 请求没拿到响应（断网之类），也记一条，方便看出是哪个接口挂了
async function handleLoadingFailed(source, params) {
  const key = `${source.tabId}:${params.requestId}`;
  const item = pendingRequests.get(key);
  if (!item) return;
  pendingRequests.delete(key);
  await recordRequest(item.tabId, item.pageUrl, {
    id: key,
    url: item.url,
    method: item.method,
    status: 0,
    contentType: '',
    failed: true,
    at: item.at,
  });
}

// 写入前串行化，避免并发请求互相覆盖
let recordQueue = Promise.resolve();

function recordRequest(tabId, pageUrl, patch) {
  recordQueue = recordQueue
    .then(async () => {
      const cache = await cachePromise;
      cache.recent = upsertRecord(cache.recent, { tabId, pageUrl: pageUrl || '', ...patch }, RECENT_LIMIT);
      await chrome.storage.session.set({ [RECENT_KEY]: cache.recent });
    })
    .catch((err) => console.warn('[apiMock] 记录请求失败:', err));
  return recordQueue;
}

async function readResponseBody(tabId, requestId) {
  if (!requestId) return { text: null, omitted: false };
  let result;
  try {
    result = await withTimeout(
      chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', { requestId }),
      5000,
    );
  } catch {
    return { text: null, omitted: false };
  }
  // 二进制响应用 base64 传，拿来当静态 mock 数据没有意义
  if (!result || result.base64Encoded) return { text: null, omitted: false };
  const text = result.body || '';
  if (text.length > MAX_BODY_CHARS) return { text: null, omitted: true };
  return { text, omitted: false };
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

const SKIP_FORWARD_HEADERS = new Set([
  'host',
  'origin',
  'referer',
  'connection',
  'content-length',
  'content-encoding',
  'accept-encoding',
]);

async function fulfillFromRemote(tabId, requestId, rule, request) {
  const method = String((request && request.method) || 'GET').toUpperCase();
  try {
    const target = buildTargetUrl(rule.remoteUrl, request);
    const init = {
      method,
      headers: forwardHeaders(request),
      signal: AbortSignal.timeout(15000),
    };
    const body = requestBody(request);
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = body;

    const res = await fetch(target, init);
    const text = await res.text();
    const contentType = res.headers.get('content-type') || 'application/json';
    const payload = method === 'HEAD' ? '' : applyFixedFields(text, rule.fixedFields);
    await fulfill(tabId, requestId, {
      status: res.status,
      headers: [
        { name: 'Content-Type', value: contentType },
        ...corsHeaders(request),
        { name: 'Cache-Control', value: 'no-store' },
      ],
      body: method === 'HEAD' ? undefined : payload,
    });
    return { status: res.status, contentType, body: payload };
  } catch (err) {
    const detail = String((err && err.message) || err);
    const payload = JSON.stringify({ error: '转发到远程 Mock 失败', detail, url: rule.remoteUrl });
    await fulfill(tabId, requestId, {
      status: 502,
      headers: [
        { name: 'Content-Type', value: 'application/json' },
        ...corsHeaders(request),
      ],
      body: payload,
    });
    return { status: 502, contentType: 'application/json', body: payload };
  }
}

// 用户填的地址决定路径，原请求的 query 合并进去（地址上已有的参数优先保留）
function buildTargetUrl(rawUrl, request) {
  const target = new URL(rawUrl);
  const source = new URL(request.url);
  for (const [key, value] of source.searchParams) {
    if (!target.searchParams.has(key)) target.searchParams.append(key, value);
  }
  return target.toString();
}

function forwardHeaders(request) {
  const headers = (request && request.headers) || {};
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SKIP_FORWARD_HEADERS.has(key.toLowerCase())) continue;
    out[key] = String(value);
  }
  return out;
}

// CDP 的 postData 是 base64
function requestBody(request) {
  const raw = request && request.postData;
  if (!raw) return undefined;
  try {
    const binary = atob(raw);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return undefined;
  }
}

async function fulfill(tabId, requestId, { status, headers, body }) {
  const params = { requestId, responseCode: status, responseHeaders: headers };
  if (body !== undefined && status !== 204 && status !== 304) params.body = toBase64(body);
  await chrome.debugger.sendCommand({ tabId }, 'Fetch.fulfillRequest', params);
}

async function continueRequest(tabId, requestId) {
  await chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', { requestId });
}

function requestHeader(request, name) {
  const headers = (request && request.headers) || {};
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key]) : '';
}

function corsHeaders(request) {
  const origin = requestHeader(request, 'origin');
  const headers = [{ name: 'Access-Control-Allow-Origin', value: origin || '*' }];
  if (origin) {
    headers.push({ name: 'Access-Control-Allow-Credentials', value: 'true' });
    headers.push({ name: 'Vary', value: 'Origin' });
  }
  return headers;
}

function preflightHeaders(request) {
  const requested = requestHeader(request, 'access-control-request-headers');
  return [
    ...corsHeaders(request),
    {
      name: 'Access-Control-Allow-Methods',
      value: 'GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS',
    },
    { name: 'Access-Control-Allow-Headers', value: requested || '*' },
    { name: 'Access-Control-Max-Age', value: '600' },
  ];
}

function mockHeaders(rule, request) {
  return [
    { name: 'Content-Type', value: rule.contentType || 'application/json' },
    ...corsHeaders(request),
    { name: 'Cache-Control', value: 'no-store' },
  ];
}

async function recordHit(rule) {
  const now = Date.now();
  if (now - (lastHitWrite.get(rule.id) || 0) < 2000) return;
  lastHitWrite.set(rule.id, now);
  const { rules } = await chrome.storage.local.get('rules');
  const next = (rules || []).map((r) => (r.id === rule.id ? { ...r, lastHitAt: now } : r));
  await chrome.storage.local.set({ rules: next });
}

function toBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
