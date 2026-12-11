import test from 'node:test';
import assert from 'node:assert/strict';
import { RECENT_LIMIT, upsertRecord, buildRuleFromRecord, originOf } from './request-log.js';

test('upsertRecord 新记录排最前并限制条数', () => {
  let list = [];
  for (let i = 0; i < RECENT_LIMIT + 3; i++) {
    list = upsertRecord(list, { id: `r${i}`, url: `/u${i}` });
  }
  assert.equal(list.length, RECENT_LIMIT);
  assert.equal(list[0].id, `r${RECENT_LIMIT + 2}`);
});

test('upsertRecord 同 id 原地更新，不重复占位', () => {
  let list = upsertRecord([], { id: 'a', url: '/x', status: 0 });
  list = upsertRecord(list, { id: 'a', status: 200, body: '{"ok":1}' });
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 200);
  assert.equal(list[0].body, '{"ok":1}');
  assert.equal(list[0].url, '/x');
});

test('buildRuleFromRecord 用记录生成精确匹配的静态规则', () => {
  const rule = buildRuleFromRecord(
    {
      url: 'http://localhost:8080/api/user/list?page=1',
      method: 'POST',
      status: 201,
      contentType: 'application/json',
      body: '{"total":1}',
    },
    null,
    'id-1',
  );
  assert.equal(rule.id, 'id-1');
  assert.equal(rule.matchType, 'exact');
  assert.equal(rule.method, 'POST');
  assert.equal(rule.url, 'http://localhost:8080/api/user/list?page=1');
  assert.equal(rule.status, 201);
  assert.equal(rule.contentType, 'application/json');
  assert.equal(rule.body, '{"total":1}');
  assert.equal(rule.mockSource, 'static');
  assert.equal(rule.enabled, true);
  assert.equal(rule.delay, 0);
});

test('buildRuleFromRecord 更新已有规则时保留 id 和固定字段', () => {
  const existing = { id: 'old', fixedFields: { 'data.id': 1 }, delay: 500, enabled: false };
  const rule = buildRuleFromRecord({ url: '/u', method: 'GET', status: 200 }, existing, 'new');
  assert.equal(rule.id, 'old');
  assert.deepEqual(rule.fixedFields, { 'data.id': 1 });
  assert.equal(rule.delay, 500);
  assert.equal(rule.enabled, false);
});

test('buildRuleFromRecord 缺响应体时留空而不是写 undefined', () => {
  const rule = buildRuleFromRecord({ url: '/u', method: 'GET', status: 200 }, null, 'id-2');
  assert.equal(rule.body, '');
  assert.equal(rule.status, 200);
});

test('originOf 取 host，拿不到就返回空串', () => {
  assert.equal(originOf('http://localhost:8080/x?a=1'), 'localhost:8080');
  assert.equal(originOf('not-a-url'), '');
});
