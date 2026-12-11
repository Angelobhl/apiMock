import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFixedFields, applyFixedFields } from './fixed-fields.js';

test('空内容表示不固定任何字段', () => {
  assert.deepEqual(parseFixedFields(''), { ok: true, value: null, error: null });
  assert.deepEqual(parseFixedFields('   '), { ok: true, value: null, error: null });
});

test('合法 JSON 对象能解析出来', () => {
  const result = parseFixedFields('{"data.id": "10001"}');
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { 'data.id': '10001' });
});

test('不是 JSON 或者不是对象时报错', () => {
  assert.equal(parseFixedFields('{"a": }').ok, false);
  assert.equal(parseFixedFields('[1,2]').ok, false);
  assert.equal(parseFixedFields('"abc"').ok, false);
});

test('固定一个普通字段', () => {
  const result = applyFixedFields('{"data":{"id":7,"name":"a"}}', { 'data.id': '10001' });
  assert.deepEqual(JSON.parse(result), { data: { id: '10001', name: 'a' } });
});

test('固定顶层字段', () => {
  const result = applyFixedFields('{"code":0}', { code: 999 });
  assert.deepEqual(JSON.parse(result), { code: 999 });
});

test('固定数组里的某一项', () => {
  const result = applyFixedFields('{"list":[{"id":1},{"id":2}]}', { 'list[1].id': 100 });
  assert.deepEqual(JSON.parse(result), { list: [{ id: 1 }, { id: 100 }] });
});

test('固定数组里的每一项', () => {
  const result = applyFixedFields('{"list":[{"id":1},{"id":2}]}', { 'list[].id': 100 });
  assert.deepEqual(JSON.parse(result), { list: [{ id: 100 }, { id: 100 }] });
});

test('固定整个数组', () => {
  const result = applyFixedFields('{"list":[1,2]}', { list: [9] });
  assert.deepEqual(JSON.parse(result), { list: [9] });
});

test('把数组里每一项换成同一个值', () => {
  const result = applyFixedFields('{"list":[1,2]}', { 'list[]': 9 });
  assert.deepEqual(JSON.parse(result), { list: [9, 9] });
});

test('路径不存在时不改动内容', () => {
  const original = '{"data":{"id":7}}';
  assert.equal(applyFixedFields(original, { 'nope.id': 1 }), original);
});

test('响应不是 JSON 时原样返回', () => {
  assert.equal(applyFixedFields('not json', { 'a': 1 }), 'not json');
});

test('没有固定项时原样返回', () => {
  const original = '{"data":{"id":7}}';
  assert.equal(applyFixedFields(original, null), original);
  assert.equal(applyFixedFields(original, {}), original);
});

test('原内容是格式化 JSON 时保持缩进', () => {
  const result = applyFixedFields('{\n  "id": 7\n}', { id: 1 });
  assert.equal(result, '{\n  "id": 1\n}');
});
