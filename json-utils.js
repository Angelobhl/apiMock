export function stripTrailingCommas(text) {
  let out = '';
  let inString = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += text[i + 1] ?? '';
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] === '}' || text[next] === ']') continue;
    }

    out += ch;
  }

  return out;
}

export function normalizeJson(text) {
  const raw = (text ?? '').trim();
  if (!raw) return { ok: true, json: raw, fixed: false, error: null };

  try {
    JSON.parse(raw);
    return { ok: true, json: raw, fixed: false, error: null };
  } catch {
    // 继续尝试去掉多余的逗号
  }

  const cleaned = stripTrailingCommas(raw);
  try {
    JSON.parse(cleaned);
    return { ok: true, json: cleaned, fixed: true, error: null };
  } catch (err) {
    return { ok: false, json: null, fixed: false, error: err.message };
  }
}
