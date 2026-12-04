// tools/test-json.mjs
//
// Regression tests for the "value is not lossless JSON" rejection: DSH validates
// every tool result as lossless JSON, and a single undefined (or NaN/Infinity)
// used to void the whole output — hiding the real per-drawing errors.
// No SOLIDWORKS, no LLM.
//
//   node tools/test-json.mjs

import assert from 'node:assert/strict';

import { summarize, sanitizeJson, buildBatchPayload } from '../index.js';

function assertNoUndefined(value, path = '$') {
  assert.notEqual(value, undefined, `${path} is undefined`);
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoUndefined(v, `${path}[${i}]`));
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertNoUndefined(v, `${path}.${k}`);
  }
}

function assertLossless(value, label) {
  assertNoUndefined(value, label);
  const round = JSON.parse(JSON.stringify(value));
  assert.deepEqual(round, value, `${label} must survive a JSON round-trip`);
}

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

test('sanitizeJson drops undefined object keys', () => {
  const out = sanitizeJson({ a: 1, b: undefined, c: { d: undefined, e: 'x' } });
  assertLossless(out, 'dropped-keys');
  assert.deepEqual(out, { a: 1, c: { e: 'x' } });
});

test('sanitizeJson maps array undefined to null and non-finite numbers to null', () => {
  const out = sanitizeJson({ arr: [1, undefined, NaN, Infinity, -Infinity, 'x'], top: undefined });
  assertLossless(out, 'array+numbers');
  assert.deepEqual(out.arr, [1, null, null, null, null, 'x']);
  assert.ok(!('top' in out), 'undefined object keys must be dropped, not nulled');
  assert.equal(sanitizeJson(undefined), null, 'a bare undefined value becomes null');
});

test('fully failed batch payload is lossless JSON (root cause B)', () => {
  const results = [
    { ok: false, drawing: 'D:\\a.SLDDRW', error: '提取失败：同名文档已在 SolidWorks 中打开' },
    { ok: false, drawing: 'D:\\b.SLDDRW', error: 'LLM 调用失败：timeout' },
  ];
  const payload = sanitizeJson(buildBatchPayload(results, 'lmstudio/qwen', { found: 2, offset: 0 }));
  assertLossless(payload, 'failed-batch');
  assert.equal(payload.ok, false);
  assert.equal(payload.overall, null);
  assert.deepEqual(payload.items, []);
  assert.equal(payload.facts, null);
  assert.equal(payload.reportPath, null);
  assert.equal(payload.results.length, 2);
  assert.match(payload.results[0].error, /同名文档/);
});

test('mixed batch keeps the first success summary and stays lossless', () => {
  const ok = {
    ok: true,
    drawing: 'D:\\b.SLDDRW',
    model: 'lmstudio/qwen',
    overall: 'fail',
    summary: '存在 1 项不符合',
    counts: { pass: 1, fail: 1, uncertain: 0 },
    items: [{ id: 'x', status: 'fail', evidence: 'e', suggestion: 's' }],
    facts: { views: 2 },
    artifacts: { report: 'D:\\r.md' },
    reportPath: 'D:\\r.md',
    warnings: [],
  };
  const results = [{ ok: false, drawing: 'D:\\a.SLDDRW', error: 'boom' }, ok];
  const payload = sanitizeJson(buildBatchPayload(results, 'lmstudio/qwen', { found: 2 }));
  assertLossless(payload, 'mixed-batch');
  assert.equal(payload.ok, false);
  assert.equal(payload.overall, 'fail');
  assert.equal(payload.drawing, 'D:\\b.SLDDRW');
});

test('part-drawing facts with missing overall dims carry view:null and stay lossless (root cause A)', () => {
  const digest = {
    file: { name: 'X.SLDDRW', sheetCount: 1 },
    layers: [],
    sheets: [{
      name: '图纸1',
      paperSizeCode: 6,
      widthMm: 210,
      heightMm: 297,
      scale: '1:1',
      firstAngle: true,
      template: '',
      sheetFormat: '',
      customProps: {},
      views: [{
        name: 'V1',
        typeCode: 1,
        scale: '1:1',
        referencedModel: 'X.SLDprt',
        displayDimensionCount: 1,
        annotationCount: 0,
        outlineMm: 0,
        outlineHeightMm: 0,
      }],
      dimensions: [{ name: 'D1', valueMm: 10, precision: 2, toleranceType: 0, arrowStyle: 0 }],
      notes: [],
      annotations: [],
      tables: [],
      modelExtentsMm: [100, 50, 20],
    }],
  };
  const s = summarize(digest);
  const missing = s.facts.missingOverallDimensions;
  assert.ok(missing.length >= 3, `expected missing overall dimensions, got ${JSON.stringify(missing)}`);
  for (const m of missing) {
    assert.notEqual(m.view, undefined, `view must not be undefined, got ${typeof m.view}`);
    assert.equal(m.view, null);
  }
  assertLossless(s.facts, 'facts');
});

console.log(`\n${passed} tests passed.`);
