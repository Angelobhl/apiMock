export function parseFixedFields(text) {
  const raw = (text ?? '').trim();
  if (!raw) return { ok: true, value: null, error: null };

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, value: null, error: err.message };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, value: null, error: '要写成 {"字段路径": 值} 的形式' };
  }
  return { ok: true, value: parsed, error: null };
}

export function applyFixedFields(text, fixed) {
  if (typeof text !== 'string' || !fixed || typeof fixed !== 'object') return text;
  const paths = Object.keys(fixed);
  if (!paths.length) return text;

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // 不是 JSON 就没法按路径改，原样返回
    return text;
  }

  let changed = false;
  for (const [path, value] of Object.entries(fixed)) {
    if (assignPath(data, path.split('.').filter(Boolean), value)) changed = true;
  }
  if (!changed) return text;

  return text.includes('\n') ? JSON.stringify(data, null, 2) : JSON.stringify(data);
}

// 路径支持 data.id、data.list[0].id、data.list[].id 三种写法
// 中间路径必须已经存在，否则不会凭空造出字段
function assignPath(node, segments, value) {
  if (!segments.length) return false;
  const [head, ...rest] = segments;
  const matched = /^([^[\]]+)(?:\[(\d*)\])?$/.exec(head);
  if (!matched) return false;

  const [, key, index] = matched;

  if (index === undefined) {
    if (!isObject(node)) return false;
    if (!rest.length) {
      node[key] = value;
      return true;
    }
    if (!isObject(node[key])) return false;
    return assignPath(node[key], rest, value);
  }

  if (!isObject(node)) return false;
  const list = node[key];
  if (!Array.isArray(list)) return false;

  if (index === '') {
    if (!rest.length) {
      for (let i = 0; i < list.length; i++) list[i] = value;
      return list.length > 0;
    }
    let changed = false;
    for (let i = 0; i < list.length; i++) {
      if (!isObject(list[i])) continue;
      changed = assignPath(list[i], rest, value) || changed;
    }
    return changed;
  }

  const position = Number(index);
  if (!rest.length) {
    list[position] = value;
    return true;
  }
  if (!isObject(list[position])) return false;
  return assignPath(list[position], rest, value);
}

function isObject(value) {
  return value !== null && typeof value === 'object';
}
