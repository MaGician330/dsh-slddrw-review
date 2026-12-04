// tools/test-real-drawing.mjs
//
// End-to-end routing test of slddrw_standard_check against a real .SLDDRW:
// real path resolution, real ask-gate routing, real SOLIDWORKS extraction and a
// real report on disk. Only the final LLM judging is replaced by a local stub
// (canned JSON verdicts), because this harness has no DSH ctx.llm runtime and
// the goal is to verify path + model routing without spending tokens.
//
//   node tools/test-real-drawing.mjs "D:\path\drawing.SLDDRW"
//
// Flow:
//   A. execute(drawing)            → expect needModelChoice (ask gate, no SolidWorks)
//   B. execute(drawing, mode=local)→ real extraction + stub judging + report.md
//      (config carries localProvider/localModel to simulate a configured preset)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { apply, _resetSessionChoiceForTest } from '../index.js';

const drawing = process.argv[2];
if (!drawing || !fs.existsSync(drawing)) {
  console.error(`找不到图纸：${drawing ?? '(未传参)'}`);
  process.exit(2);
}

const DSH_CURRENT = { provider: 'deepseek', model: 'deepseek-reasoner' };
const LOCAL_PRESET = { localProvider: 'lmstudio', localModel: 'qwen3.5-9b' };

// --- mock DSH host ---------------------------------------------------------
const llmRequests = [];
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
    // Stub judge: echoes back a canned verdict for every checklist id found in
    // the prompt. The deterministic fact guards in index.js then override the
    // objective items with the REAL extracted facts, so the report still
    // reflects genuine data.
    stream(req) {
      llmRequests.push({ provider: req.provider, model: req.model });
      const userText = req.messages?.[0]?.content?.[0]?.text ?? '';
      const ids = [...userText.matchAll(/id=([^｜\n]+)/g)].map((m) => m[1].trim());
      const text = JSON.stringify({
        overall: 'pass',
        summary: '（桩判定）LLM 环节被本地桩替换：本报告仅验证路径与模型路由，条目结论来自确定性事实校验。',
        items: ids.map((id) => ({ id, status: 'pass', evidence: '桩数据：pass', suggestion: '' })),
      });
      return (async function* () {
        yield { type: 'block-end', block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  },
  get(key) {
    if (key === 'agentDefaultModel') return { currentSelection: () => DSH_CURRENT };
    return undefined;
  },
};
const registered = [];

_resetSessionChoiceForTest();
apply(ctx, {
  timeoutMs: 300000,
  ...LOCAL_PRESET,
});
const tool = registered.find((t) => t.name === 'slddrw_standard_check');
if (!tool) {
  console.error('slddrw_standard_check 未注册');
  process.exit(2);
}

// --- Step A: default ask gate ---------------------------------------------
console.log('--- Step A：默认调用（应先询问模型，不启动 SolidWorks）---');
const a = await tool.execute({ drawing }, { agent: 'routing-test' });
if (!a.needModelChoice) {
  console.error('失败：默认调用没有触发 needModelChoice');
  console.error(JSON.stringify(a, null, 2).slice(0, 2000));
  process.exit(1);
}
console.log(`ok - needModelChoice 返回，选项 ${a.options.length} 个：`);
for (const o of a.options) {
  console.log(`    ${o.mode.padEnd(6)} ${o.label}${o.provider ? `：${o.provider}/${o.model}` : ''}`);
}
console.log('render 输出（即助手会转述给用户的问题）：');
for (const r of tool.output.render({}, a)) console.log(r.text);

// --- Step B: route to the local preset ------------------------------------
console.log('\n--- Step B：modelMode=local（真实提取 + 桩判定 + 真实报告）---');
console.log(`图纸：${drawing}`);
const b = await tool.execute({ drawing, modelMode: 'local' }, { agent: 'routing-test' });
if (!b || b.ok !== true) {
  console.error('失败：检查未成功');
  console.error(JSON.stringify(b, null, 2).slice(0, 4000));
  process.exit(1);
}
if (llmRequests.length !== 1 || llmRequests[0].provider !== 'lmstudio' || llmRequests[0].model !== 'qwen3.5-9b') {
  console.error(`失败：LLM 路由不符 ${JSON.stringify(llmRequests)}`);
  process.exit(1);
}
console.log(`ok - 判定请求路由到：${llmRequests[0].provider}/${llmRequests[0].model}（本地预设）`);
console.log(`结论：${b.overall}｜通过 ${b.counts.pass} / 不符合 ${b.counts.fail} / 待确认 ${b.counts.uncertain}`);
console.log(`摘要：${b.summary}`);
const fails = (b.items ?? []).filter((it) => it.status === 'fail');
for (const it of fails) console.log(`  ❌ ${it.title}：${it.evidence}`);
console.log(`报告：${b.reportPath}`);
console.log(`提取数据：${b.artifacts?.digest ?? ''}`);
if (b.warnings?.length) console.log(`提取告警：${b.warnings.join('；')}`);
console.log('\n全部通过：路径解析、询问短路、本地模型路由、真实提取与报告生成。');
