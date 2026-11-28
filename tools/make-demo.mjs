// Render a review result.json into a static HTML preview used for the README screenshot.
// Usage: node tools/make-demo.mjs <result.json> <out.html>

import fs from 'node:fs';
import path from 'node:path';

const [, , input, out] = process.argv;
if (!input || !out) {
  console.error('usage: node tools/make-demo.mjs <result.json> <out.html>');
  process.exit(1);
}

const result = JSON.parse(fs.readFileSync(input, 'utf8'));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const icon = (s) => (s === 'pass' ? '✅' : s === 'fail' ? '❌' : '⚠️');
const label = (s) => (s === 'pass' ? '符合' : s === 'fail' ? '不符合' : '待确认');

const rows = (result.items ?? [])
  .map((it) => `<tr class="${it.status}">
    <td class="t">${esc(it.title)}<div class="std">${esc(it.standard)}</div></td>
    <td class="v">${icon(it.status)} ${label(it.status)}</td>
    <td class="e">${esc(it.evidence)}</td>
  </tr>`)
  .join('\n');

const css = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 28px 32px 36px; background: #f6f8fb; color: #1d2733;
         font: 14px/1.5 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
  .card { max-width: 1120px; margin: 0 auto; background: #fff; border: 1px solid #dde5ef;
          border-radius: 14px; box-shadow: 0 10px 30px rgba(23,43,77,.08); overflow: hidden; }
  header { padding: 22px 26px 18px; border-bottom: 1px solid #eef2f7;
           background: linear-gradient(180deg,#fbfdff,#f2f7fd); }
  h1 { margin: 0 0 6px; font-size: 20px; letter-spacing: .2px; }
  .meta { color: #5b6b7f; font-size: 13px; }
  .verdict { display: inline-flex; align-items: center; gap: 8px; margin-top: 12px;
             padding: 6px 12px; border-radius: 999px; font-weight: 600; font-size: 13px; }
  .verdict.fail { background: #fdecec; color: #b42318; border: 1px solid #f6c9c6; }
  .verdict.warning { background: #fff6e5; color: #8a5a00; border: 1px solid #f3ddb0; }
  .verdict.pass { background: #e9f8ef; color: #17663a; border: 1px solid #bfe8cf; }
  .summary { margin-top: 10px; color: #33414f; }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; font-size: 12px; color: #63748a; font-weight: 600;
       padding: 10px 14px; background: #f7fafd; border-bottom: 1px solid #e8eef6; }
  td { padding: 10px 14px; border-bottom: 1px solid #f0f4f9; vertical-align: top; }
  tr:last-child td { border-bottom: none; }
  td.t { width: 26%; font-weight: 600; }
  td.t .std { font-weight: 400; color: #7b8a9c; font-size: 12px; margin-top: 2px; }
  td.v { width: 11%; white-space: nowrap; }
  tr.fail td { background: #fffafa; }
  td.e { color: #3b4a5a; }
  footer { padding: 12px 26px 16px; color: #7b8a9c; font-size: 12px; border-top: 1px solid #eef2f7; }
`;

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>Drawing review demo</title><style>${css}</style></head><body>
<div class="card">
  <header>
    <h1>工程图规范检查报告</h1>
    <div class="meta">5D.070.001_Stiffener.SLDDRW · A3 420×297 · 1:2 · 第一角投影</div>
    <div class="verdict ${esc(result.overall)}">${result.overall === 'fail' ? '❌ 不符合' : result.overall === 'warning' ? '⚠️ 部分需确认' : '✅ 符合'}
      · 通过 ${result.counts?.pass ?? 0} / 不符合 ${result.counts?.fail ?? 0} / 待确认 ${result.counts?.uncertain ?? 0}</div>
    <div class="summary">${esc(result.summary)}</div>
  </header>
  <table>
    <thead><tr><th>检查项</th><th>判定</th><th>依据</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <footer>数据来源：SolidWorks API 结构化提取（无截图、无 PDF）；判定模型：DSH 当前选择的 LLM</footer>
</div>
</body></html>`;

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html, 'utf8');
console.log(out);
