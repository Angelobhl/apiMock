export const RECENT_LIMIT = 20;

// 同一条请求（requestId 相同）只占一条记录：先占位，拿到响应后再补上状态码和响应体
export function upsertRecord(list, patch, limit = RECENT_LIMIT) {
  const items = Array.isArray(list) ? [...list] : [];
  const index = items.findIndex((item) => item.id === patch.id);
  if (index >= 0) items[index] = { ...items[index], ...patch };
  else items.unshift(patch);
  return items.slice(0, limit);
}

// 从一条请求记录生成规则：地址精确匹配，数据取真实响应体
export function buildRuleFromRecord(record, existing, newId) {
  const source = existing || {};
  return {
    id: source.id || newId,
    enabled: source.enabled !== false,
    url: record.url,
    matchType: 'exact',
    method: record.method || 'GET',
    status: Number(record.status) || 200,
    contentType: record.contentType || 'application/json',
    body: record.body ?? '',
    mockSource: 'static',
    remoteUrl: source.remoteUrl || '',
    fixedFields: source.fixedFields || {},
    delay: Number(source.delay) || 0,
    lastHitAt: source.lastHitAt || null,
  };
}

export function originOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}
