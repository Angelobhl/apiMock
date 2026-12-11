import { normalizeJson } from './json-utils.js';
import { parseFixedFields } from './fixed-fields.js';
import { buildRuleFromRecord, originOf } from './request-log.js';

const $ = (id) => document.getElementById(id);

const MATCH_TYPE_LABEL = { contains: '包含', exact: '精确', regex: '正则' };
const SOURCE_LABEL = { static: '静态', remote: '远程' };

const state = {
  rules: [],
  globalEnabled: true,
  currentTab: null,
  attachedTabs: [],
  tabErrors: {},
  recent: [],
};

let editingId = null;
let hintTimer = null;

init();

async function init() {
  bindEvents();
  await refresh();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.rules || changes.globalEnabled)) refresh();
    // 请求记录变动很频繁，只重画列表，不整页刷新
    if (area === 'session' && changes.recentRequests) refreshRecent();
  });

  // 侧边栏常驻，需要跟着标签页切换刷新当前标签页信息
  chrome.tabs.onActivated.addListener(() => refresh());
  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
    if (!changeInfo.url && changeInfo.status !== 'loading') return;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.id === tabId) refresh();
  });
  chrome.windows.onFocusChanged.addListener(() => refresh());
}

function bindEvents() {
  $('globalEnabled').addEventListener('change', (e) => {
    chrome.storage.local.set({ globalEnabled: e.target.checked });
  });

  $('attachBtn').addEventListener('click', onAttachClick);
  $('addBtn').addEventListener('click', () => openEditor(null));
  $('cancelBtn').addEventListener('click', closeEditor);
  $('saveBtn').addEventListener('click', onSave);
  $('fBody').addEventListener('input', validateBody);
  $('fSource').addEventListener('change', syncSourceFields);
  $('fFixed').addEventListener('input', validateFixed);

  $('ruleList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act="edit"],[data-act="del"]');
    if (!btn) return;
    const id = btn.closest('.rule').dataset.id;
    if (btn.dataset.act === 'edit') openEditor(id);
    else deleteRule(id);
  });

  $('ruleList').addEventListener('change', (e) => {
    const input = e.target.closest('[data-act="toggle"]');
    if (!input) return;
    toggleRule(input.closest('.rule').dataset.id, input.checked);
  });

  $('recentList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act="add"]');
    if (!btn) return;
    addRuleFromRequest(btn.dataset.id);
  });

  $('clearRecentBtn').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'clearRecent' }).catch(() => null);
    await refresh();
  });
}

async function refresh() {
  const [local, session, res] = await Promise.all([
    chrome.storage.local.get(['rules', 'globalEnabled']),
    chrome.storage.session.get('recentRequests').catch(() => ({})),
    chrome.runtime.sendMessage({ type: 'getState' }).catch(() => null),
  ]);

  state.rules = Array.isArray(local.rules) ? local.rules : [];
  state.globalEnabled = local.globalEnabled !== false;
  state.recent = Array.isArray(session.recentRequests) ? session.recentRequests : [];
  if (res && res.ok) {
    state.currentTab = res.currentTab;
    state.attachedTabs = res.attachedTabs || [];
    state.tabErrors = res.tabErrors || {};
  }

  renderHeader();
  renderTab();
  renderRecent();
  renderRules();
}

function renderHeader() {
  $('globalEnabled').checked = state.globalEnabled;
}

function renderTab() {
  const tab = state.currentTab;
  const urlEl = $('tabUrl');
  const stateEl = $('tabState');
  const dotEl = $('tabDot');
  const btn = $('attachBtn');
  const errEl = $('tabError');

  if (!tab) {
    urlEl.textContent = '没有活动标签页';
    urlEl.title = '';
    stateEl.textContent = '';
    dotEl.classList.remove('on');
    btn.disabled = true;
    btn.textContent = '接管此标签页';
    errEl.classList.add('hidden');
    return;
  }

  btn.disabled = false;
  urlEl.textContent = tab.url || tab.title || '(无地址)';
  urlEl.title = tab.url || '';
  stateEl.textContent = tab.attached ? '已接管' : '未接管';
  stateEl.classList.toggle('on', !!tab.attached);
  dotEl.classList.toggle('on', !!tab.attached);
  btn.textContent = tab.attached ? '取消接管' : '接管此标签页';

  const err = state.tabErrors[tab.id];
  errEl.textContent = err ? `接管失败：${err}` : '';
  errEl.classList.toggle('hidden', !err);
}

function renderRules() {
  const list = $('ruleList');
  list.textContent = '';
  $('ruleCount').textContent = state.rules.length;
  $('emptyHint').classList.toggle('hidden', state.rules.length > 0);
  for (const rule of state.rules) list.appendChild(ruleItem(rule));
}

async function refreshRecent() {
  const session = await chrome.storage.session.get('recentRequests').catch(() => ({}));
  state.recent = Array.isArray(session.recentRequests) ? session.recentRequests : [];
  renderRecent();
}

function renderRecent() {
  const list = $('recentList');
  list.textContent = '';
  const items = state.recent;
  $('recentCount').textContent = items.length;
  $('recentEmpty').classList.toggle('hidden', items.length > 0);

  // 接管了多个标签页时才显示来源，否则全是同一个页面，纯粹是噪音
  const origins = new Set(items.map((item) => item.pageUrl).filter(Boolean));
  const showOrigin = origins.size > 1;

  for (const item of items) list.appendChild(recentItem(item, showOrigin));
}

function recentItem(item, showOrigin) {
  const li = document.createElement('li');
  li.className = 'recent-item';

  const main = document.createElement('div');
  main.className = 'recent-main';

  const method = document.createElement('span');
  method.className = `method ${String(item.method).toLowerCase()}`;
  method.textContent = item.method;

  const status = document.createElement('span');
  status.className = `rule-status ${item.status ? statusClass(item.status) : 'err'}`;
  status.textContent = item.status || '失败';

  const url = document.createElement('span');
  url.className = 'recent-url';
  url.textContent = item.url;
  url.title = item.url;

  main.append(method, status, url);

  const sub = document.createElement('div');
  sub.className = 'recent-sub';

  const time = document.createElement('span');
  time.className = 'recent-time';
  time.textContent = new Date(item.at).toLocaleTimeString();
  sub.append(time);

  if (showOrigin && item.pageUrl) {
    const origin = document.createElement('span');
    origin.className = 'recent-origin';
    origin.textContent = originOf(item.pageUrl);
    origin.title = item.pageUrl;
    sub.append(origin);
  }

  if (item.mocked) {
    const flag = document.createElement('span');
    flag.className = 'recent-flag mock';
    flag.textContent = '已 mock';
    sub.append(flag);
  }

  if (item.bodyOmitted) {
    const flag = document.createElement('span');
    flag.className = 'recent-flag omitted';
    flag.textContent = '响应体过大';
    sub.append(flag);
  }

  const actions = document.createElement('div');
  actions.className = 'recent-actions';
  const add = document.createElement('button');
  add.className = 'btn small ghost';
  add.dataset.act = 'add';
  add.dataset.id = item.id;
  add.textContent = '加规则';
  add.title = '用这个请求的地址和响应数据建一条精确匹配的规则';
  actions.append(add);
  sub.append(actions);

  li.append(main, sub);
  return li;
}

async function addRuleFromRequest(id) {
  const record = state.recent.find((item) => item.id === id);
  if (!record) return;

  // 写之前重新读一次存储，避免用内存里的旧快照覆盖掉别处刚改的规则
  const { rules: current } = await chrome.storage.local.get('rules');
  const list = current || [];
  const existing = list.find((r) => r.url === record.url && r.method === record.method);
  const rule = buildRuleFromRecord(record, existing, crypto.randomUUID());
  const rules = existing
    ? list.map((r) => (r.id === rule.id ? rule : r))
    : [...list, rule];

  await chrome.storage.local.set({ rules });
  showHint(existing ? '已更新规则' : '已添加规则');
  await refresh();
}

function showHint(text) {
  const hint = $('recentHint');
  hint.textContent = text;
  hint.classList.remove('error');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => {
    hint.textContent = '';
  }, 3000);
}

function ruleItem(rule) {
  const li = document.createElement('li');
  li.className = rule.enabled === false ? 'rule off' : 'rule';
  li.dataset.id = rule.id;

  const main = document.createElement('div');
  main.className = 'rule-main';

  const method = document.createElement('span');
  method.className = `method ${String(rule.method).toLowerCase()}`;
  method.textContent = rule.method;

  const url = document.createElement('span');
  url.className = 'rule-url';
  url.textContent = rule.url;
  url.title = rule.url;

  main.append(method, url);

  // 远程 Mock 的状态码由对方决定，显示规则里的状态码会误导
  if (rule.mockSource !== 'remote') {
    const status = document.createElement('span');
    status.className = `rule-status ${statusClass(rule.status)}`;
    status.textContent = rule.status;
    main.append(status);
  }

  const sub = document.createElement('div');
  sub.className = 'rule-sub';

  const tag = document.createElement('span');
  tag.className = 'match-tag';
  tag.textContent = MATCH_TYPE_LABEL[rule.matchType] || rule.matchType;

  const source = document.createElement('span');
  source.className = `source-tag ${rule.mockSource === 'remote' ? 'remote' : 'static'}`;
  source.textContent = SOURCE_LABEL[rule.mockSource] || SOURCE_LABEL.static;

  const hit = document.createElement('span');
  hit.className = 'rule-hit';
  hit.textContent = rule.lastHitAt
    ? `命中 ${new Date(rule.lastHitAt).toLocaleTimeString()}`
    : '未命中';

  const toggle = document.createElement('label');
  toggle.className = 'mini-switch';
  toggle.title = '启用 / 停用';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.dataset.act = 'toggle';
  checkbox.checked = rule.enabled !== false;
  const track = document.createElement('span');
  track.className = 'track';
  const knob = document.createElement('span');
  knob.className = 'knob';
  track.appendChild(knob);
  toggle.append(checkbox, track);

  const actions = document.createElement('div');
  actions.className = 'rule-actions';
  actions.append(
    actionButton('编辑', 'edit'),
    actionButton('删除', 'del'),
  );

  sub.append(tag, source, hit, toggle, actions);
  li.append(main, sub);
  return li;
}

function statusClass(status) {
  const code = Number(status) || 0;
  if (code >= 500) return 'err';
  if (code >= 400) return 'warn';
  return 'ok';
}

function actionButton(text, act) {  const btn = document.createElement('button');
  btn.className = act === 'del' ? 'btn small danger' : 'btn small ghost';
  btn.dataset.act = act;
  btn.textContent = text;
  return btn;
}

async function onAttachClick() {
  const tab = state.currentTab;
  if (!tab) return;
  const btn = $('attachBtn');
  btn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({
      type: tab.attached ? 'detachTab' : 'attachTab',
      tabId: tab.id,
    });
    if (res && !res.ok) {
      state.tabErrors[tab.id] = res.error;
    }
  } finally {
    btn.disabled = false;
    await refresh();
  }
}

function openEditor(id) {
  const rule = id ? state.rules.find((r) => r.id === id) : null;
  editingId = rule ? rule.id : null;
  $('editorTitle').textContent = rule ? '编辑规则' : '新增规则';
  $('fUrl').value = rule ? rule.url : '';
  $('fMatchType').value = rule ? rule.matchType : 'contains';
  $('fMethod').value = rule ? rule.method : 'ALL';
  $('fStatus').value = rule ? rule.status : 200;
  $('fDelay').value = rule ? rule.delay || 0 : 0;
  $('fContentType').value = rule ? rule.contentType : 'application/json';
  $('fBody').value = rule ? rule.body || '' : '';
  $('fSource').value = rule && rule.mockSource === 'remote' ? 'remote' : 'static';
  $('fRemoteUrl').value = rule ? rule.remoteUrl || '' : '';
  $('fFixed').value = rule && rule.fixedFields ? JSON.stringify(rule.fixedFields, null, 2) : '';
  $('fixedBox').open = !!(rule && rule.fixedFields);
  $('editor').classList.remove('hidden');
  syncSourceFields();
  validateBody();
  validateFixed();
  $('editor').scrollIntoView({ block: 'nearest' });
  $('fUrl').focus();
}

function syncSourceFields() {
  const isRemote = $('fSource').value === 'remote';
  $('staticFields').classList.toggle('hidden', isRemote);
  $('remoteFields').classList.toggle('hidden', !isRemote);
  $('remoteHint').textContent = '';
  $('remoteHint').classList.remove('error');
}

function closeEditor() {
  editingId = null;
  $('editor').classList.add('hidden');
  $('bodyHint').textContent = '';
  $('remoteHint').textContent = '';
  $('remoteHint').classList.remove('error');
  $('fixedHint').textContent = '';
  $('fixedHint').classList.remove('error');
}

function validateFixed() {
  const hint = $('fixedHint');
  const result = parseFixedFields($('fFixed').value);
  hint.classList.remove('error');
  if (!result.ok) {
    hint.textContent = `JSON 格式有误：${result.error}`;
    hint.classList.add('error');
    return;
  }
  const count = result.value ? Object.keys(result.value).length : 0;
  hint.textContent = count ? `命中后固定 ${count} 个字段` : '';
}

function validateBody() {
  const hint = $('bodyHint');
  const type = $('fContentType').value || '';
  const body = $('fBody').value;
  hint.classList.remove('error');

  if (!type.includes('json') || !body.trim()) {
    hint.textContent = '';
    return;
  }

  const result = normalizeJson(body);
  if (!result.ok) {
    hint.textContent = `JSON 格式有误：${result.error}`;
    hint.classList.add('error');
    return;
  }
  hint.textContent = result.fixed ? '检测到多余的逗号，保存时会自动清理' : '';
}

function checkRemoteUrl(value) {
  if (!value) return '请填写远程 Mock 地址';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return '地址格式不对，需要完整的 http(s) 地址';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '只支持 http / https 地址';
  }
  return null;
}

async function onSave() {
  const url = $('fUrl').value.trim();
  if (!url) {
    $('fUrl').focus();
    return;
  }

  const source = $('fSource').value === 'remote' ? 'remote' : 'static';
  const remoteUrl = $('fRemoteUrl').value.trim();
  if (source === 'remote') {
    const problem = checkRemoteUrl(remoteUrl);
    if (problem) {
      const hint = $('remoteHint');
      hint.textContent = problem;
      hint.classList.add('error');
      $('fRemoteUrl').focus();
      return;
    }
  }

  const fixed = parseFixedFields($('fFixed').value);
  if (!fixed.ok) {
    const hint = $('fixedHint');
    hint.textContent = `JSON 格式有误：${fixed.error}`;
    hint.classList.add('error');
    $('fFixed').focus();
    return;
  }

  const existing = editingId ? state.rules.find((r) => r.id === editingId) : null;
  const contentType = $('fContentType').value.trim() || 'application/json';
  const rawBody = $('fBody').value;
  const rule = {
    id: existing ? existing.id : crypto.randomUUID(),
    enabled: existing ? existing.enabled !== false : true,
    url,
    matchType: $('fMatchType').value,
    method: $('fMethod').value,
    status: Number($('fStatus').value) || 200,
    contentType,
    body: contentType.includes('json')
      ? normalizeJson(rawBody).json ?? rawBody
      : rawBody,
    mockSource: source,
    remoteUrl,
    fixedFields: fixed.value,
    delay: Math.max(0, Number($('fDelay').value) || 0),
    lastHitAt: existing ? existing.lastHitAt || null : null,
  };

  // 写之前重新读一次存储，避免用内存里的旧快照覆盖掉别处刚改的规则
  const { rules: current } = await chrome.storage.local.get('rules');
  const rules = existing
    ? (current || []).map((r) => (r.id === rule.id ? rule : r))
    : [...(current || []), rule];

  await chrome.storage.local.set({ rules });
  closeEditor();
  await refresh();
}

async function toggleRule(id, enabled) {
  const { rules: current } = await chrome.storage.local.get('rules');
  const rules = (current || []).map((r) => (r.id === id ? { ...r, enabled } : r));
  await chrome.storage.local.set({ rules });
  await refresh();
}

async function deleteRule(id) {
  const { rules: current } = await chrome.storage.local.get('rules');
  const rules = (current || []).filter((r) => r.id !== id);
  await chrome.storage.local.set({ rules });
  if (editingId === id) closeEditor();
  await refresh();
}
