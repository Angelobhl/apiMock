function urlMatches(rule, url) {
  const pattern = rule.url || '';
  if (!pattern) return false;
  switch (rule.matchType) {
    case 'exact':
      return url === pattern;
    case 'regex':
      try {
        return new RegExp(pattern).test(url);
      } catch {
        return false;
      }
    case 'contains':
    default:
      return url.includes(pattern);
  }
}

export function matchRule(rules, { url, method }) {
  if (!Array.isArray(rules)) return null;
  const upper = String(method || '').toUpperCase();
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue;
    if (rule.method && rule.method !== 'ALL' && rule.method !== upper) continue;
    if (urlMatches(rule, url)) return rule;
  }
  return null;
}
