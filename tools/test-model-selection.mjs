// tools/test-model-selection.mjs
//
// Verifies the judge-model selection logic of slddrw_standard_check without
// SOLIDWORKS or a real LLM: the "ask" short-circuit, presets, legacy fixed
// config, session memory and per-call override priority.
//
//   node tools/test-model-selection.mjs
//
// Uses a mock ctx (stub tools.register / llm.stream / agentDefaultModel) and a
// temp folder with an empty fake .SLDDRW. The ask short-circuit must return
// before any extractor or LLM call, so nothing else is exercised.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply, resolveSelection, buildModelOptions, _resetSessionChoiceForTest } from '../index.js';

const DSH_CURRENT = { provider: 'deepseek', model: 'deepseek-reasoner' };

function makeCtx({ dsh = DSH_CURRENT } = {}) {
  const registered = [];
  const llmCalls = [];
  const ctx = {
    effect(fn) {
      fn();
      return () => { };
    },
    tools: {
      register(tool) {
        registered.push(tool);
        return () => { };
      },
    },
    llm: {
      stream(req) {
        llmCalls.push(req);
        throw new Error('llm.stream must not be reached in these tests');
      },
    },
    get(key) {
      if (key === 'agentDefaultModel') {
        return { currentSelection: () => dsh };
      }
      return undefined;
    },
  };
  return { ctx, registered, llmCalls };
}

function getTool(registered, name) {
  const tool = registered.find((t) => t.name === name);
  assert.ok(tool, `tool ${name} should be registered`);
  return tool;
}

function makeFakeDrawingDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slddrw-model-test-'));
  fs.writeFileSync(path.join(dir, 'Fake.001.SLDDRW'), '');
  return dir;
}

let passed = 0;
function test(name, fn) {
  _resetSessionChoiceForTest();
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

// ---------------------------------------------------------------------------

test('default (nothing configured) asks, options include DSH current + custom', () => {
  const { ctx } = makeCtx();
  const cfg = { modelMode: 'ask' };
  const sel = resolveSelection(ctx, cfg, {});
  assert.equal(sel.needsChoice, true);
  assert.equal(sel.mode, 'ask');
  const modes = sel.options.map((o) => o.mode);
  assert.ok(modes.includes('dsh'), 'dsh option should be offered');
  assert.ok(modes.includes('custom'), 'custom option should be offered');
  assert.ok(!modes.includes('api') && !modes.includes('local'), 'unconfigured presets must not appear');
});

test('configured presets appear in options', () => {
  const { ctx } = makeCtx();
  const cfg = {
    modelMode: 'ask',
    apiProvider: 'deepseek',
    apiModel: 'deepseek-chat',
    localProvider: 'lmstudio',
    localModel: 'qwen3.5-9b',
  };
  const options = buildModelOptions(ctx, cfg);
  assert.deepEqual(
    options.map((o) => `${o.mode}:${o.provider}/${o.model}`),
    [
      'api:deepseek/deepseek-chat',
      'local:lmstudio/qwen3.5-9b',
      'dsh:deepseek/deepseek-reasoner',
      'custom:/',
    ],
  );
});

test('modelMode api / local / dsh resolve to their targets', () => {
  const { ctx } = makeCtx();
  const cfg = { modelMode: 'ask', apiProvider: 'deepseek', apiModel: 'deepseek-chat', localProvider: 'lmstudio', localModel: 'qwen3.5-9b' };
  assert.deepEqual(
    { provider: resolveSelection(ctx, cfg, { modelMode: 'api' }).provider, model: resolveSelection(ctx, cfg, { modelMode: 'api' }).model },
    { provider: 'deepseek', model: 'deepseek-chat' },
  );
  const local = resolveSelection(ctx, { modelMode: 'ask', localProvider: 'lmstudio', localModel: 'qwen3.5-9b' }, { modelMode: 'local' });
  assert.equal(local.provider, 'lmstudio');
  assert.equal(local.model, 'qwen3.5-9b');
  const dsh = resolveSelection(ctx, cfg, { modelMode: 'dsh' });
  assert.deepEqual({ provider: dsh.provider, model: dsh.model }, DSH_CURRENT);
});

test('modelMode without a configured preset needs a choice with a reason', () => {
  const { ctx } = makeCtx();
  const sel = resolveSelection(ctx, { modelMode: 'ask' }, { modelMode: 'local' });
  assert.equal(sel.needsChoice, true);
  assert.match(sel.reason, /localProvider\/localModel/);
});

test('legacy fixed config provider/model never asks (back-compat)', () => {
  const { ctx } = makeCtx();
  const sel = resolveSelection(ctx, { modelMode: 'ask', provider: 'lmstudio', model: 'qwen3.5-9b' }, {});
  assert.equal(sel.needsChoice, undefined);
  assert.equal(sel.provider, 'lmstudio');
  assert.equal(sel.model, 'qwen3.5-9b');
  assert.equal(sel.mode, 'config-fixed');
});

test('config modelMode preset is honored without per-call args', () => {
  const { ctx } = makeCtx();
  const sel = resolveSelection(ctx, { modelMode: 'local', localProvider: 'lmstudio', localModel: 'qwen3.5-9b' }, {});
  assert.equal(sel.needsChoice, undefined);
  assert.equal(sel.provider, 'lmstudio');
});

test('per-call provider/model has the highest priority', () => {
  const { ctx } = makeCtx();
  const sel = resolveSelection(
    ctx,
    { modelMode: 'local', localProvider: 'lmstudio', localModel: 'qwen3.5-9b', provider: 'a', model: 'b' },
    { provider: 'ollama', model: 'qwen3:8b', modelMode: 'dsh' },
  );
  assert.equal(sel.needsChoice, undefined);
  assert.equal(sel.provider, 'ollama');
  assert.equal(sel.model, 'qwen3:8b');
  assert.equal(sel.mode, 'custom');
});

test('session memory: an explicit choice stops later asks', () => {
  const { ctx } = makeCtx();
  const cfg = { modelMode: 'ask', localProvider: 'lmstudio', localModel: 'qwen3.5-9b' };
  const first = resolveSelection(ctx, cfg, { modelMode: 'local' });
  assert.equal(first.needsChoice, undefined);
  const second = resolveSelection(ctx, cfg, {});
  assert.equal(second.needsChoice, undefined);
  assert.equal(second.provider, 'lmstudio');
  assert.equal(second.model, 'qwen3.5-9b');
});

test('askModelOnce: false re-asks every call', () => {
  const { ctx } = makeCtx();
  const cfg = { modelMode: 'ask', localProvider: 'lmstudio', localModel: 'qwen3.5-9b' };
  resolveSelection(ctx, cfg, { modelMode: 'local' });
  const again = resolveSelection(ctx, { ...cfg, askModelOnce: false }, {});
  assert.equal(again.needsChoice, true);
});

test('execute: ask short-circuits before SolidWorks and the llm', async () => {
  const { ctx, registered, llmCalls } = makeCtx();
  apply(ctx, {});
  const tool = getTool(registered, 'slddrw_standard_check');
  const dir = makeFakeDrawingDir();
  try {
    const result = await tool.execute({ drawing: dir }, { agent: 'test' });
    assert.equal(result.needModelChoice, true);
    assert.equal(result.ok, true);
    assert.ok(Array.isArray(result.options) && result.options.length >= 2, 'options are listed');
    assert.equal(result.batch.found, 1);
    assert.equal(llmCalls.length, 0, 'llm.stream must not be called');
    assert.equal(fs.existsSync(path.join(dir, '.slddrw-check')), false, 'no report dir should be created');
    // render() must turn the choice payload into a readable question
    const rendered = tool.output.render({}, result);
    const text = rendered.map((r) => r.text).join('\n');
    assert.match(text, /请选择检查判定用的模型/);
    assert.match(text, /沿用 DSH 当前模型/);
    assert.match(text, /重新调用/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The path beyond the ask gate (modelMode=dsh/custom/local) is NOT exercised here:
// it would launch the real SOLIDWORKS extractor. Selection itself is covered by the
// resolveSelection tests above; end-to-end needs a real drawing on an interactive
// desktop and stays a manual step.

console.log(`\n${passed} tests passed.`);
