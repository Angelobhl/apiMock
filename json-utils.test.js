import test from 'node:test';
import assert from 'node:assert/strict';
import { stripTrailingCommas, normalizeJson } from './json-utils.js';

const SAMPLE = `{
    "data": {
        "total": 0,
        "list": [
            {
                "id": 0,
            },
        ],
    },
}`;

test('去掉对象和数组里的尾随逗号', () => {
  assert.equal(stripTrailingCommas('{"a":1,}'), '{"a":1}');
  assert.equal(stripTrailingCommas('[1,2,]'), '[1,2]');
  assert.equal(stripTrailingCommas('{"a":[1,],}'), '{"a":[1]}');
});

test('不动字符串里的逗号', () => {
  assert.equal(stripTrailingCommas('{"a":"x,}"}'), '{"a":"x,}"}');
  assert.equal(stripTrailingCommas('{"a":"1," ,}'), '{"a":"1," }');
});

test('字符串里的转义引号不会打断解析', () => {
  const input = '{"a":"he said \\"hi,\\"", "b":1,}';
  assert.equal(stripTrailingCommas(input), '{"a":"he said \\"hi,\\"", "b":1}');
});

test('用户示例格式可以被修正成合法 JSON', () => {
  const result = normalizeJson(SAMPLE);
  assert.equal(result.ok, true);
  assert.equal(result.fixed, true);
  assert.deepEqual(JSON.parse(result.json), { data: { total: 0, list: [{ id: 0 }] } });
});

test('合法 JSON 原样保留，不重新格式化', () => {
  const valid = '{\n    "a": 1\n}';
  const result = normalizeJson(valid);
  assert.equal(result.ok, true);
  assert.equal(result.fixed, false);
  assert.equal(result.json, valid);
});

test('空内容不算错误', () => {
  assert.equal(normalizeJson('').ok, true);
  assert.equal(normalizeJson('   ').ok, true);
});

test('修不好的 JSON 报错', () => {
  const result = normalizeJson('{"a": }');
  assert.equal(result.ok, false);
  assert.ok(result.error);
});
