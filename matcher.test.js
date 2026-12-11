import test from 'node:test';
import assert from 'node:assert/strict';
import { matchRule } from './matcher.js';

const rule = (over = {}) => ({
  id: 'r1',
  enabled: true,
  url: '/api/user',
  matchType: 'contains',
  method: 'GET',
  status: 200,
  contentType: 'application/json',
  body: '{}',
  delay: 0,
  ...over,
});

test('contains 匹配子串', () => {
  const r = rule();
  assert.equal(matchRule([r], { url: 'https://a.com/api/user/list', method: 'GET' }), r);
  assert.equal(matchRule([r], { url: 'https://a.com/api/order', method: 'GET' }), null);
});

test('exact 匹配完整地址', () => {
  const r = rule({ matchType: 'exact', url: 'https://a.com/api/user' });
  assert.equal(matchRule([r], { url: 'https://a.com/api/user', method: 'GET' }), r);
  assert.equal(matchRule([r], { url: 'https://a.com/api/user?x=1', method: 'GET' }), null);
});

test('regex 匹配', () => {
  const r = rule({ matchType: 'regex', url: '^https://a\\.com/api/\\d+$' });
  assert.equal(matchRule([r], { url: 'https://a.com/api/12', method: 'GET' }), r);
  assert.equal(matchRule([r], { url: 'https://a.com/api/abc', method: 'GET' }), null);
});

test('非法正则不会抛错，直接不匹配', () => {
  const r = rule({ matchType: 'regex', url: '([' });
  assert.equal(matchRule([r], { url: 'https://a.com/api/user', method: 'GET' }), null);
});

test('方法必须一致', () => {
  const r = rule({ method: 'POST' });
  assert.equal(matchRule([r], { url: '/api/user', method: 'POST' }), r);
  assert.equal(matchRule([r], { url: '/api/user', method: 'GET' }), null);
});

test('方法大小写不敏感', () => {
  const r = rule({ method: 'POST' });
  assert.equal(matchRule([r], { url: '/api/user', method: 'post' }), r);
});

test('method = ALL 匹配任意方法', () => {
  const r = rule({ method: 'ALL' });
  assert.equal(matchRule([r], { url: '/api/user', method: 'DELETE' }), r);
});

test('停用的规则不参与匹配', () => {
  const r = rule({ enabled: false });
  assert.equal(matchRule([r], { url: '/api/user', method: 'GET' }), null);
});

test('多条规则按顺序取首个命中', () => {
  const first = rule({ id: 'a', url: '/api' });
  const second = rule({ id: 'b', url: '/api/user' });
  assert.equal(matchRule([first, second], { url: '/api/user', method: 'GET' }), first);
  assert.equal(matchRule([second, first], { url: '/api/user', method: 'GET' }), second);
});

test('空规则列表返回 null', () => {
  assert.equal(matchRule([], { url: '/api/user', method: 'GET' }), null);
  assert.equal(matchRule(null, { url: '/api/user', method: 'GET' }), null);
});
