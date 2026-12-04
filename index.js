// dsh-slddrw-review
//
// Reads a SolidWorks drawing (.SLDDRW) through the SolidWorks COM API, turns it into
// a structured data digest (no images), has the LLM selected in DeepSeek Harness judge
// each drafting-standard item, and writes a JSON + Markdown report.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTRACT_SCRIPT = path.join(PKG_DIR, 'scripts', 'extract-drawing.ps1');
const DEFAULT_CHECKLIST = path.join(PKG_DIR, 'standards', 'gbt-drawing.json');

const PAPER = {
  0: 'A(letter)', 1: 'A(letter)竖向', 2: 'B', 3: 'C', 4: 'D', 5: 'E',
  6: 'A4', 7: 'A4竖向', 8: 'A3', 9: 'A2', 10: 'A1', 11: 'A0', 12: '自定义',
};
const VIEW_TYPE = {
  1: '图纸视图', 2: '剖视图', 3: '局部放大视图', 4: '投影视图', 5: '辅助视图',
  6: '标准三视图', 7: '命名视图', 8: '相对视图', 9: '分离视图', 10: '交替位置视图',
};
const ANN_TYPE = {
  1: '螺纹装饰线', 2: '基准标识', 3: '基准目标', 4: '尺寸', 5: '形位公差', 6: '注释',
  7: '表面粗糙度', 8: '焊接符号', 9: '自定义符号', 10: '定位销', 11: '引线', 12: '块',
  13: '中心标记', 14: '表格', 15: '中心线', 16: '基准原点', 17: '焊缝', 18: '修订云',
};
const TOL = {
  0: '无公差', 1: '基本尺寸', 2: '双向公差', 3: '极限尺寸', 4: '对称公差', 5: '最小',
  6: '最大', 7: '公制', 8: '配合+公差', 9: '仅配合', 10: '块', 11: '一般公差',
};
const LINE_STYLE = { 0: '实线', 1: '虚线', 2: '双点画线', 3: '点划线', 4: '中心线', 5: '缝合线', 6: '粗点划线', 7: '默认' };
const LINE_WIDTH = { 0: '细', 1: '正常', 2: '粗', 3: '粗2', 4: '粗3', 5: '粗4', 6: '粗5', 7: '粗6', 8: '数值', 9: '图层', 10: '自定义', '-1': '无' };

// GB/T 14690 preferred scales.
const PREFERRED_SCALES = new Set([
  '1:1', '2:1', '5:1', '1:2', '1:5', '1:10', '1:20', '1:50', '1:100', '1:200', '1:500', '1:1000',
]);

// GB/T 14690 also permits these (not preferred): report as a hint, not a failure.
const ALLOWED_SCALES = new Set([
  '1:1.5', '1:2.5', '1:3', '1:4', '1:6', '1:8', '1:15', '1:25', '1:30', '1:40', '1:60',
  '1:80', '1:150', '1:250', '1:300', '1:400', '1:600', '1:800', '1:1500',
  '2.5:1', '4:1', '10:1', '20:1', '40:1', '50:1', '100:1',
]);

export const name = 'dsh-slddrw-review';

const DEFAULTS = {
  provider: '',
  model: '',
  modelMode: 'ask',
  apiProvider: '',
  apiModel: '',
  localProvider: '',
  localModel: '',
  askModelOnce: true,
  temperature: 0.1,
  maxTokens: 2500,
  reasoningEffort: 'low',
  timeoutMs: 900000,
  solidWorksDir: 'D:\\ProgramFiles\\SOLIDWORKS Corp\\SOLIDWORKS',
  reportDir: '',
};

export const inject = ['tools', 'llm'];

// Judge-model choice remembered for this DSH session so batch reruns don't re-ask.
// In-memory only, never persisted; reset through the test helper below.
let sessionChoice = null;

export function _resetSessionChoiceForTest() {
  sessionChoice = null;
}

function clip(value, max) {
  const s = String(value ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function rel(p) {
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
}

function stripQuotes(value) {
  return String(value ?? '').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.slddrw-check', '.idea', '.vscode', '$recycle.bin']);

// Recursively collect .SLDDRW files under a directory, sorted for stable batching.
function walkDrawings(root, nameFilter = '') {
  const found = [];
  const filter = String(nameFilter || '').trim().toLowerCase();
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name.toLowerCase())) visit(full);
      } else if (entry.isFile() && /\.slddrw$/i.test(entry.name)) {
        if (!filter || entry.name.toLowerCase().includes(filter)) found.push(full);
      }
    }
  };
  visit(root);
  found.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  return found;
}

// Expand an absolute glob such as D:\drawings\**\*.SLDDRW under its fixed prefix.
function expandGlob(globAbs) {
  const escaped = globAbs
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^\\\\/]*')
    .replace(/\?/g, '.')
    .replace(/\u0001/g, '.*');
  const re = new RegExp(`^${escaped}$`, 'i');
  const wildcardAt = globAbs.search(/[*?]/);
  const prefix = wildcardAt >= 0 ? globAbs.slice(0, wildcardAt) : globAbs;
  const base = prefix.endsWith(path.sep) ? prefix : path.dirname(prefix);
  if (!fs.existsSync(base)) return [];
  const results = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name.toLowerCase())) visit(full);
      } else if (entry.isFile() && re.test(full)) {
        results.push(full);
      }
    }
  };
  visit(base);
  results.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  return results;
}

// Default discovery root is the Session working directory, not the host process cwd
// (the process cwd is the DSH profile directory and is almost never what the user means).
async function resolveBase(ctx, exec, root) {
  const raw = stripQuotes(root);
  if (raw && path.isAbsolute(raw)) return raw;
  let cwd = process.cwd();
  try {
    const wd = ctx.get('workingDirectory');
    if (wd && exec && exec.agent && typeof wd.ensure === 'function') {
      const resolved = await wd.ensure(exec.agent, exec.signal);
      if (resolved) cwd = resolved;
    }
  } catch { }
  return raw ? path.resolve(cwd, raw) : cwd;
}

function timestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function runExtractor(drawing, outFile, cfg) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', EXTRACT_SCRIPT,
        '-Drawing', drawing,
        '-Out', outFile,
        '-SolidWorksDir', cfg.solidWorksDir,
      ],
      { timeout: cfg.timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || '').trim().split(/\r?\n/).slice(-8).join('\n');
          reject(new Error(`SolidWorks 数据提取失败：${err.message}${detail ? `\n${detail}` : ''}`));
          return;
        }
        resolve();
      },
    );
  });
}

function summarize(digest) {
  const sheet = digest.sheets?.[0] ?? {};
  const allViews = Array.isArray(sheet.views) ? sheet.views : [];
  const views = allViews.filter((v) => v && typeof v.name === 'string' && !v.name.startsWith('*'));
  const dims = Array.isArray(sheet.dimensions) ? sheet.dimensions : [];
  const notes = Array.isArray(sheet.notes) ? sheet.notes : [];
  const anns = Array.isArray(sheet.annotations) ? sheet.annotations : [];
  const tables = Array.isArray(sheet.tables) ? sheet.tables : [];
  const layers = Array.isArray(digest.layers) ? digest.layers : [];

  const annCount = {};
  for (const a of anns) {
    const label = ANN_TYPE[a.type] ?? `未知(${a.type})`;
    annCount[label] = (annCount[label] ?? 0) + 1;
  }

  const values = dims.map((d) => (typeof d.valueMm === 'number' ? Math.round(d.valueMm * 100) / 100 : null)).filter((v) => v !== null);
  const valueCount = {};
  for (const v of values) valueCount[v] = (valueCount[v] ?? 0) + 1;
  const duplicated = Object.entries(valueCount).filter(([, n]) => n > 1).map(([v, n]) => `${v}mm×${n}`);

  const notesText = notes.map((n) => n.text).filter(Boolean);
  const techNotes = notesText.filter((t) => /技术要求|未注|去毛刺|热处理|表面处理|未注公差/.test(t));

  const refs = views.map((v) => v.referencedModel).filter(Boolean);
  // Prefer exact model extents (part drawings); fall back to view outline x scale,
  // which also covers annotations and is therefore only a hint.
  const scaleFactor = (text) => {
    const m = String(text || '').match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
    if (!m) return 1;
    const a = Number(m[1]);
    const b = Number(m[2]);
    return b === 0 ? 1 : b / a;
  };
  const modelExtents = Array.isArray(sheet.modelExtentsMm)
    ? sheet.modelExtentsMm.map(Number).filter((n) => n > 0)
    : [];
  const extentCandidates = [];
  if (modelExtents.length > 0) {
    for (const value of modelExtents) {
      extentCandidates.push({ value: Math.round(value * 10) / 10, source: 'model' });
    }
  } else {
    const viewExtents = views
      .filter((v) => v.outlineMm > 0 && v.outlineHeightMm > 0)
      .map((v) => {
        const f = scaleFactor(v.scale);
        return { name: v.name, w: v.outlineMm * f, h: v.outlineHeightMm * f };
      });
    for (const e of viewExtents) {
      for (const value of [e.w, e.h]) {
        if (value >= 5 && !extentCandidates.some((x) => Math.abs(x.value - value) <= 1)) {
          extentCandidates.push({ value: Math.round(value * 10) / 10, source: 'outline', view: e.name });
        }
      }
    }
  }
  // Exact extents must match a dimension within 0.5%; outline-based hints also allow
  // for the view outline being inflated by annotations (up to 25%).
  const missingOverall = extentCandidates
    .filter((c) => {
      if (c.source === 'model') {
        return !values.some((v) => Math.abs(v - c.value) <= Math.max(0.6, c.value * 0.005));
      }
      const nearest = values.reduce((best, v) => (Math.abs(v - c.value) < Math.abs(best - c.value) ? v : best), -Infinity);
      const gap = Number.isFinite(nearest) ? Math.abs(nearest - c.value) / Math.max(1, c.value) : 1;
      return gap > 0.25;
    })
    .map((c) => ({ value: c.value, source: c.source, view: c.view ?? null }));
  const diameterDimensions = dims.filter((d) => d.dimType === 6).length;
  const overriddenDims = dims.filter((d) => d.overridden === 1);
  const danglingAnns = anns.filter((a) => a.dangling === 1);
  const holeCalloutDims = dims.filter((d) => d.holeCallout === 1).length;
  const gtolTexts = anns.filter((a) => a.type === 5).map((a) => String(a.text || ''));
  const datumLabels = anns.filter((a) => a.type === 2).map((a) => String(a.text || '').trim().toUpperCase()).filter(Boolean);
  const referencedDatums = [...new Set(gtolTexts.flatMap((t) => (String(t).toUpperCase().match(/[A-Z]/g) || [])))];
  const undefinedDatums = referencedDatums.filter((d) => !datumLabels.some((l) => l.includes(d)));
  const balloons = notes.filter((n) => /^\d{1,3}$/.test(String(n.text || '').trim())).length;
  const blankProps = Object.entries(sheet.customProps ?? {}).filter(([, v]) => !String(v ?? '').trim()).map(([k]) => k);
  const refModel = refs[0] ?? '';
  const refKind = /\.sldasm$/i.test(refModel) ? '装配体' : /\.sldprt$/i.test(refModel) ? '零件' : '未知';
  const scaledOk = PREFERRED_SCALES.has(sheet.scale ?? '');
  const facts = {
    sheets: digest.file?.sheetCount ?? 1,
    paper: PAPER[sheet.paperSizeCode] ?? `未知(${sheet.paperSizeCode})`,
    sizeMm: sheet.widthMm && sheet.heightMm ? `${sheet.widthMm}×${sheet.heightMm}` : '',
    scale: sheet.scale ?? '',
    scaleIsPreferred: scaledOk,
    scaleNote: scaledOk
      ? '在 GB/T 14690 优先比例内'
      : (ALLOWED_SCALES.has(sheet.scale ?? '') ? '属于允许比例，但不是优先比例，提示即可' : '不在 GB/T 14690 比例系列内'),
    template: sheet.template ?? '',
    sheetFormat: sheet.sheetFormat ?? '',
    referencedModel: refModel,
    fileName: digest.file?.name ?? '',
    referencedModelKind: refKind,
    standardViewPlaceholders: allViews.length - views.length,
    firstAngle: sheet.firstAngle === true ? '第一角投影' : sheet.firstAngle === false ? '第三角投影' : '未知',
    views: views.length,
    viewNames: views.map((v) => `${v.name}(${VIEW_TYPE[v.typeCode] ?? '视图'},${v.scale || '-'})`).slice(0, 20),
    dimensions: dims.length,
    dimensionValues: values.slice(0, 60),
    duplicatedDimensionValues: duplicated,
    dimensionsWithoutTolerance: dims.filter((d) => (d.toleranceType ?? 0) === 0).length,
    dimensionsWithFit: dims.filter((d) => d.fit && d.fit !== ',' && d.fit.trim() !== '').length,
    precisionValues: [...new Set(dims.map((d) => d.precision).filter((p) => typeof p === 'number' && p >= 0))],
    arrowStyles: [...new Set(dims.map((d) => d.arrowStyle).filter((a) => typeof a === 'number' && a >= 0))],
    annotations: annCount,
    noteCount: notes.length,
    hasTechnicalRequirements: techNotes.length > 0,
    tables: tables.length,
    bomRows: tables.filter((t) => t.kind === 'bom').reduce((n, t) => n + (t.rows ?? 0), 0),
    layers: layers.length,
    customProperties: Object.keys(sheet.customProps ?? {}).length,
    modelExtentsMm: modelExtents,
    missingOverallDimensions: missingOverall,
    diameterDimensions,
    centerMarks: Number(annCount['中心标记'] ?? 0),
    overriddenDimensions: overriddenDims.length,
    overriddenDimensionNames: overriddenDims.slice(0, 8).map((d) => d.name),
    danglingAnnotations: danglingAnns.length,
    holeCalloutDimensions: holeCalloutDims,
    datumTags: datumLabels.length,
    referencedDatums,
    undefinedDatums,
    balloonCount: balloons,
    blankCustomProperties: blankProps,
  };
  return { sheet, facts, notesText, tables, layers, dims, views, anns };
}

function buildDigestForPrompt(digest, s) {
  const sheet = s.sheet;
  return {
    file: digest.file,
    sheet: {
      name: sheet.name,
      paperSize: PAPER[sheet.paperSizeCode] ?? sheet.paperSizeCode,
      widthMm: sheet.widthMm,
      heightMm: sheet.heightMm,
      scale: sheet.scale,
      firstAngle: sheet.firstAngle,
      template: clip(sheet.template, 160),
      sheetFormat: sheet.sheetFormat,
      customProps: sheet.customProps ?? {},
    },
    views: s.views.map((v) => ({
      name: v.name,
      type: VIEW_TYPE[v.typeCode] ?? v.typeCode,
      scale: v.scale,
      referencedModel: v.referencedModel,
      dimensions: v.displayDimensionCount ?? 0,
      annotations: v.annotationCount ?? 0,
    })),
    dimensions: s.dims.slice(0, 80).map((d) => ({
      name: d.name,
      valueMm: d.valueMm,
      precision: d.precision,
      tolerance: TOL[d.toleranceType] ?? d.toleranceType,
      fit: d.fit,
      arrowStyle: d.arrowStyle,
      overridden: d.overridden === 1,
      holeCallout: d.holeCallout === 1,
    })),
    notes: s.notesText.slice(0, 30).map((t) => clip(t, 240)),
    annotationCounts: (() => {
      const out = {};
      for (const a of s.anns) {
        const label = ANN_TYPE[a.type] ?? `未知(${a.type})`;
        out[label] = (out[label] ?? 0) + 1;
      }
      return out;
    })(),
    tables: s.tables.slice(0, 3).map((t) => ({
      kind: t.kind ?? 'table',
      rows: t.rows,
      cols: t.cols,
      header: t.header ?? [],
      text: (t.text ?? []).slice(0, 30).map((row) => clip(row, 200)),
    })),
    layers: s.layers.slice(0, 40).map((l) => ({
      name: l.name,
      style: LINE_STYLE[l.style] ?? l.style,
      width: LINE_WIDTH[l.width] ?? l.width,
      visible: l.visible,
    })),
  };
}

function buildPrompts(checklist, digest, digestForPrompt, facts) {
  const items = checklist.items ?? [];
  const list = items
    .map((it, i) => `${i + 1}. id=${it.id}｜${it.title}｜标准:${it.standard}｜严重度:${it.severity}\n   判定要求：${it.question}`)
    .join('\n');

  const system = [
    '你是资深机械制图审核员，熟悉 GB/T 14689（图幅）、GB/T 14690（比例）、GB/T 10609.1/2（标题栏与明细栏）、',
    'GB/T 4457.4（图线）、GB/T 14691（字体）、GB/T 4458.1（视图）、GB/T 4458.4（尺寸标注）、GB/T 131（表面粗糙度）、',
    'GB/T 1182（几何公差）、GB/T 1800（极限与配合）等标准。',
    '用户会给你一份从 SolidWorks 工程图只读提取的结构化数据（不是图片）。请逐条判定检查项。',
    '',
    '硬性要求：',
    '1. 只能依据给定数据和客观事实判定，禁止臆测图中没有出现的内容。',
    '2. 数据不足以判断时，status 必须为 "uncertain"，并在 evidence 中写清缺少什么数据。',
    '3. evidence 必须引用具体数值或条目（例如“图纸比例=1:0.5”“尺寸值 100 出现 2 次”）。',
    '4. 标题栏文字、明细栏文字常保存在“图纸格式”中，结构化数据可能读不到；这类检查项若数据缺失，判 uncertain 并建议人工核对，不要直接判 fail。',
    '5. 预标记是已确认事实：overriddenDimensions>0 → overridden-dims 判 fail；danglingAnnotations>0 → dangling-annotations 判 fail；undefinedDatums 非空 → datums 判 fail；有孔但 diameterDimensions 与 holeCalloutDimensions 都为 0 → hole-callouts 判 fail；missingOverallDimensions 非空 → dimensions 判 fail。',
    '6. evidence 不超过 40 字，suggestion 不超过 30 字；判为 pass 的项 suggestion 留空字符串。',
    '7. 客观事实中已给出纸幅、比例性质（优先/允许/超范围）、引用模型类型（零件/装配体）、缺尺寸结论等，直接采用，不要推翻或重复推导。',
    '8. 只输出一个 JSON 对象，不要输出 Markdown 代码块，不要输出解释文字。',
    '',
    '输出格式：',
    '{"overall":"pass|fail|warning","summary":"一句话结论","items":[{"id":"检查项id","status":"pass|fail|uncertain","evidence":"依据","suggestion":"改进建议，可为空字符串"}]}',
  ].join('\n');

  const user = [
    `工程图文件：${digest.file?.name ?? ''}`,
    '',
    '检查项（逐项判定，id 必须原样返回，不得增删）：',
    list,
    '',
    '客观事实：',
    JSON.stringify(facts, null, 1),
    '',
    '结构化数据：',
    JSON.stringify(digestForPrompt, null, 1),
    '',
    '请输出 JSON。',
  ].join('\n');

  return { system, user };
}

function dshSelection(ctx) {
  try {
    const svc = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined;
    const sel = svc && typeof svc.currentSelection === 'function' ? svc.currentSelection() : undefined;
    if (sel && sel.provider && sel.model) return { provider: String(sel.provider), model: String(sel.model) };
  } catch { }
  return { provider: '', model: '' };
}

// Options offered to the user when the judge model must be chosen. Presets only appear
// when configured; DSH's current selection and a custom provider/model always do.
function buildModelOptions(ctx, cfg) {
  const options = [];
  if (cfg.apiProvider && cfg.apiModel) {
    options.push({ mode: 'api', label: 'API 模型', provider: String(cfg.apiProvider), model: String(cfg.apiModel) });
  }
  if (cfg.localProvider && cfg.localModel) {
    options.push({ mode: 'local', label: '本地模型', provider: String(cfg.localProvider), model: String(cfg.localModel) });
  }
  const dsh = dshSelection(ctx);
  if (dsh.provider && dsh.model) {
    options.push({ mode: 'dsh', label: '沿用 DSH 当前模型', provider: dsh.provider, model: dsh.model });
  }
  options.push({ mode: 'custom', label: '自定义', provider: '', model: '' });
  return options;
}

// Judge-model resolution for the drawing-check phase. The generation-phase model (the
// DSH current selection) is only one of the choices, so the check can run on a cheap
// local model instead. Priority: per-call provider/model → per-call modelMode →
// legacy fixed config (provider/model) → config modelMode preset → session memory →
// ask the user (needModelChoice).
function resolveSelection(ctx, cfg, args) {
  const preset = (kind) => {
    if (kind === 'api' && cfg.apiProvider && cfg.apiModel) {
      return { provider: String(cfg.apiProvider), model: String(cfg.apiModel) };
    }
    if (kind === 'local' && cfg.localProvider && cfg.localModel) {
      return { provider: String(cfg.localProvider), model: String(cfg.localModel) };
    }
    return null;
  };
  const fromMode = (mode) => {
    if (mode === 'api' || mode === 'local') {
      const p = preset(mode);
      if (p) return { ...p, mode };
      return {
        needsChoice: true,
        mode,
        reason: `配置里没有设置 ${mode === 'api' ? 'apiProvider/apiModel' : 'localProvider/localModel'}`,
      };
    }
    if (mode === 'dsh') {
      const sel = dshSelection(ctx);
      if (sel.provider && sel.model) return { ...sel, mode };
      return { needsChoice: true, mode, reason: 'DSH 当前没有选择模型' };
    }
    if (mode === 'custom') {
      return { needsChoice: true, mode, reason: 'custom 模式需要同时传 provider 和 model' };
    }
    return { needsChoice: true, mode: 'ask' };
  };

  if (args && args.provider && args.model) {
    const sel = { provider: String(args.provider), model: String(args.model), mode: 'custom' };
    sessionChoice = sel;
    return sel;
  }
  const argsMode = String(args?.modelMode ?? '').trim().toLowerCase();
  if (argsMode && argsMode !== 'ask') {
    const sel = fromMode(argsMode);
    if (!sel.needsChoice) sessionChoice = sel;
    return sel;
  }
  if (cfg.provider && cfg.model) {
    return { provider: String(cfg.provider), model: String(cfg.model), mode: 'config-fixed' };
  }
  const cfgMode = String(cfg.modelMode ?? '').trim().toLowerCase();
  if (cfgMode && cfgMode !== 'ask') return fromMode(cfgMode);
  if (cfg.askModelOnce !== false && sessionChoice) {
    return { ...sessionChoice, mode: sessionChoice.mode ?? 'remembered' };
  }
  return { needsChoice: true, mode: 'ask', options: buildModelOptions(ctx, cfg) };
}

async function callLlm(ctx, selection, cfg, system, user, signal) {
  const provider = selection.provider;
  const model = selection.model;
  if (!provider || !model) {
    throw new Error('没有可用的 LLM：请在 DSH 中选择模型，或在插件配置里设置 provider / model');
  }
  if (!ctx.llm || typeof ctx.llm.stream !== 'function') {
    throw new Error('当前 DSH 未提供 llm 服务，无法进行判定');
  }

  let text = '';
  const stream = ctx.llm.stream({
    provider,
    model,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    temperature: cfg.temperature,
    maxTokens: cfg.maxTokens,
    ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}),
    signal,
  });

  for await (const chunk of stream) {
    if (chunk.type === 'block-end') {
      const block = chunk.block;
      if (block && block.type === 'text') text += block.text;
    } else if (chunk.type === 'finish') {
      const reason = chunk.reason;
      if (reason && (reason.kind === 'error' || reason.kind === 'aborted')) {
        const failure = reason.failure ?? {};
        throw new Error(`LLM 调用失败：${failure.message ?? reason.kind}${failure.code ? ` (${failure.code})` : ''}`);
      }
    }
  }
  return { text, provider, model };
}

function parseJsonLoose(text) {
  let t = String(text ?? '').trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first >= 0 && last > first) t = t.slice(first, last + 1);
  return JSON.parse(t);
}

// Hard facts from the extracted data override model judgement on objective items,
// so a 4B model cannot fail a drawing whose paper size and scale are provably valid.
const EXPECTED_SIZES = {
  A4: [210, 297], A3: [297, 420], A2: [420, 594], A1: [594, 841], A0: [841, 1189],
};

function applyFactGuards(items, facts) {
  const byId = new Map(items.map((it) => [it.id, it]));
  const set = (id, status, note) => {
    const it = byId.get(id);
    if (!it) return;
    const prev = it.status;
    it.status = status;
    const text = note ? `（事实校验：${note}）` : '';
    if (text) it.evidence = prev === status ? `${text}${it.evidence}` : text;
    if (status !== 'fail') it.suggestion = it.suggestion || '';
  };

  const paper = facts.paper;
  const expect = EXPECTED_SIZES[paper];
  const actual = String(facts.sizeMm || '')
    .split('×')
    .map((n) => Number(n))
    .sort((a, b) => a - b);
  const paperOk = Boolean(expect) && expect[0] === actual[0] && expect[1] === actual[1];
  if (paperOk) {
    const it = byId.get('sheet-format');
    if (it && it.status === 'fail') {
      set('sheet-format', 'uncertain', `${paper} 幅面与尺寸一致，图框需人工确认`);
    }
  }

  const scaleNote = String(facts.scaleNote || '');
  if (/优先比例内/.test(scaleNote)) {
    set('scale', 'pass', `${facts.scale} 属于 GB/T 14690 优先比例`);
  } else if (/允许比例/.test(scaleNote)) {
    set('scale', 'pass', `${facts.scale} 属于允许比例，非优先但合规`);
  }

  if (facts.referencedModelKind === '零件') {
    set('bom', 'pass', '零件图无明细栏属正常');
  } else if (facts.referencedModelKind === '装配体' && Number(facts.bomRows || 0) === 0) {
    set('bom', 'uncertain', '装配体但明细栏数据未读出，需人工核对');
  }

  if (Number(facts.customProperties || 0) <= 1) {
    const it = byId.get('title-block');
    if (it && it.status !== 'uncertain') {
      set('title-block', 'uncertain', '标题栏文字位于图纸格式，结构化数据未包含');
    }
  }

  if (!facts.hasTechnicalRequirements) {
    set('technical-requirements', 'uncertain', '未读到技术要求注释，可能在图纸格式中');
  }

  // No solid evidence for these two: the data cannot see surface-finish symbols or layers
  // reliably, so a "pass" would overstate what was checked.
  if (Number(facts.annotations?.['表面粗糙度'] ?? 0) === 0 && !facts.hasTechnicalRequirements) {
    set('surface-finish', 'uncertain', '未读到粗糙度符号，也无技术要求说明');
  }
  if (Number(facts.layers || 0) === 0) {
    set('line-types', 'uncertain', '未读到图层/线型信息');
  }

  // Dimension completeness: a view outline much larger than any annotated value
  // means an overall size is very likely missing.
  const missing = Array.isArray(facts.missingOverallDimensions) ? facts.missingOverallDimensions : [];
  const exactMissing = missing.filter((c) => c.source === 'model' && c.value >= 10);
  const hintMissing = missing.filter((c) => c.source !== 'model' && c.value >= 10);
  if (exactMissing.length > 0) {
    const desc = exactMissing.slice(0, 3).map((c) => `${c.value}mm`).join('、');
    set('dimensions', 'fail', `模型外形 ${desc} 无对应尺寸标注`);
  } else if (hintMissing.length > 0) {
    set('dimensions', 'uncertain', `视图轮廓约 ${hintMissing.slice(0, 2).map((c) => `${c.value}mm`).join('、')} 无匹配尺寸，疑似缺总尺寸`);
  }
  if (Number(facts.centerMarks || 0) > 0 && Number(facts.diameterDimensions || 0) === 0) {
    const it = byId.get('dimensions');
    if (it && it.status !== 'fail') {
      set('dimensions', 'uncertain', '图上有中心标记但无直径尺寸标注');
    }
  }

  // Deterministic pre-flags: these are facts read from SolidWorks, not model guesses.
  if (Number(facts.overriddenDimensions || 0) > 0) {
    const names = (facts.overriddenDimensionNames || []).slice(0, 3).join('、');
    set('overridden-dims', 'fail', `${facts.overriddenDimensions} 个尺寸的显示值被手工改写${names ? `：${names}` : ''}`);
  }
  if (Number(facts.danglingAnnotations || 0) > 0) {
    set('dangling-annotations', 'fail', `${facts.danglingAnnotations} 个标注悬空（参考几何已丢失）`);
  }
  if ((facts.undefinedDatums || []).length > 0) {
    set('datums', 'fail', `公差框引用了未定义的基准：${facts.undefinedDatums.join('、')}`);
    const g = byId.get('gd-and-t');
    if (g && g.status === 'pass') set('gd-and-t', 'uncertain', '存在未定义基准');
  }
  if (Number(facts.centerMarks || 0) > 0 && Number(facts.holeCalloutDimensions || 0) === 0 && Number(facts.diameterDimensions || 0) === 0) {
    set('hole-callouts', 'fail', `${facts.centerMarks} 个孔特征没有任何直径/孔标注`);
  }

  // Checks whose data is not available in this pipeline must stay uncertain rather than pass.
  set('lettering', 'uncertain', '无字体/字号数据');
  set('crowding', 'uncertain', '无版面坐标数据');
  set('manufacturability', 'uncertain', '无模型几何数据');

  const props = facts.customProps || {};
  const propText = Object.entries(props).map(([k, v]) => `${k}=${v}`).join(';');
  if (!/公差|tolerance|未注|单位|unit/i.test(propText)) {
    set('tolerance-block', 'uncertain', '未读到未注公差/单位相关属性');
  }
  if (!/版本|版次|修订|rev/i.test(propText)) {
    set('revision-table', 'uncertain', '未读到版本/修订相关属性');
  }
  if (facts.referencedModelKind === '装配体' && Number(facts.bomRows || 0) === 0) {
    set('bom-balloons', 'uncertain', '明细栏数据不可读，无法核对球标');
  }

  // Consistency: the file name carries the drawing number; a matching referenced model
  // name is enough to confirm the pair even when title-block text is unreadable.
  const stem = String(facts.fileName || '').replace(/\.[^.]+$/, '');
  const refName = String(facts.referencedModel || '').replace(/\.[^.]+$/, '');
  if (stem && refName && (stem === refName || stem.includes(refName) || refName.includes(stem))) {
    set('consistency', 'pass', `文件名与引用模型一致（${stem}）`);
  }
  if (facts.referencedModelKind === '零件') {
    set('bom-balloons', 'pass', '零件图无明细栏/球标');
  }

  const labels = Array.isArray(facts.viewNames) ? facts.viewNames : [];
  const hasSectionView = labels.some((n) => /剖视|局部放大/.test(String(n)));
  if (!hasSectionView) {
    set('view-labels', 'pass', '无剖视/局部放大视图，无需标签');
  } else if (!labels.some((n) => /[A-Z]\s*-\s*[A-Z]|局部|放大/.test(String(n)))) {
    set('view-labels', 'uncertain', '存在剖视/局部放大视图但名称无标签');
  }

  return items;
}

function normalizeResult(parsed, checklist) {
  const byId = new Map(checklist.items.map((it) => [it.id, it]));
  const items = [];
  for (const item of checklist.items) {
    const got = (parsed.items ?? []).find((x) => x && x.id === item.id);
    const status = ['pass', 'fail', 'uncertain'].includes(got?.status) ? got.status : 'uncertain';
    items.push({
      id: item.id,
      title: item.title,
      standard: item.standard,
      severity: item.severity,
      status,
      evidence: clip(got?.evidence ?? '', 400),
      suggestion: clip(got?.suggestion ?? '', 400),
    });
  }
  const counts = { pass: 0, fail: 0, uncertain: 0 };
  for (const it of items) counts[it.status] += 1;

  const overall = ['pass', 'fail', 'warning'].includes(parsed.overall)
    ? parsed.overall
    : counts.fail > 0 ? 'fail' : counts.uncertain > 0 ? 'warning' : 'pass';

  return {
    overall,
    summary: clip(parsed.summary ?? '', 300),
    counts,
    items,
    unknownIds: (parsed.items ?? []).map((x) => x?.id).filter((id) => id && !byId.has(id)),
  };
}

function writeReport(dir, digest, result, meta) {
  const lines = [];
  lines.push(`# 工程图规范性检查报告`);
  lines.push('');
  lines.push(`- 工程图：\`${digest.file?.name ?? ''}\``);
  lines.push(`- 路径：${digest.file?.path ?? ''}`);
  lines.push(`- 图幅/比例：${meta.facts.paper} ${meta.facts.sizeMm}，比例 ${meta.facts.scale || '未标注'}（${meta.facts.firstAngle}）`);
  lines.push(`- 判定模型：${meta.model}（DSH LLM）`);
  lines.push(`- 检查项：${meta.checklist.title}（${meta.checklist.items.length} 项）`);
  lines.push(`- 时间：${new Date().toLocaleString('zh-CN')}`);
  lines.push('');
  lines.push(`## 结论：${result.overall === 'pass' ? '符合' : result.overall === 'fail' ? '不符合' : '部分需确认'}（通过 ${result.counts.pass} / 不符合 ${result.counts.fail} / 待确认 ${result.counts.uncertain}）`);
  lines.push('');
  if (result.summary) {
    lines.push(result.summary);
    lines.push('');
  }
  lines.push('| # | 检查项 | 标准 | 判定 | 依据 | 建议 |');
  lines.push('|---|---|---|---|---|---|');
  result.items.forEach((it, i) => {
    const icon = it.status === 'pass' ? '✅ 符合' : it.status === 'fail' ? '❌ 不符合' : '⚠️ 待确认';
    const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    lines.push(`| ${i + 1} | ${cell(it.title)} | ${cell(it.standard)} | ${icon} | ${cell(it.evidence)} | ${cell(it.suggestion)} |`);
  });
  lines.push('');
  lines.push('## 数据摘要');
  lines.push('');
  lines.push(`- 视图 ${meta.facts.views} 个；尺寸 ${meta.facts.dimensions} 个；注释 ${meta.facts.noteCount} 条；表格 ${meta.facts.tables} 个；图层 ${meta.facts.layers} 个`);
  lines.push(`- 尺寸值：${(meta.facts.dimensionValues ?? []).join(', ') || '无'}`);
  lines.push(`- 重复尺寸值：${(meta.facts.duplicatedDimensionValues ?? []).join(', ') || '无'}`);
  lines.push(`- 注释类型：${Object.entries(meta.facts.annotations ?? {}).map(([k, v]) => `${k}×${v}`).join('，') || '无'}`);
  if (meta.facts.missingOverallDimensions?.length) {
    lines.push(`- 缺总尺寸：${meta.facts.missingOverallDimensions.map((c) => `${c.value}mm`).join('、')}`);
  }
  const flags = [
    `尺寸值被覆盖 ${meta.facts.overriddenDimensions ?? 0} 个`,
    `悬空标注 ${meta.facts.danglingAnnotations ?? 0} 个`,
    `孔标注 ${meta.facts.holeCalloutDimensions ?? 0} 个`,
    `直径尺寸 ${meta.facts.diameterDimensions ?? 0} 个`,
    `基准标签 ${meta.facts.datumTags ?? 0} 个`,
    `未定义基准 ${(meta.facts.undefinedDatums ?? []).length} 个`,
    `球标 ${meta.facts.balloonCount ?? 0} 个`,
  ];
  lines.push(`- 预标记：${flags.join('；')}`);
  if (digest.errors?.length) {
    lines.push('');
    lines.push('## 提取告警');
    for (const e of digest.errors) lines.push(`- ${e}`);
  }
  const reportPath = path.join(dir, 'report.md');
  fs.writeFileSync(reportPath, `\uFEFF${lines.join('\n')}`, 'utf8');
  return reportPath;
}

async function runCheck(ctx, config, file, checklist, selection, modelLabel, base, args) {
  const stem = path.basename(file, path.extname(file));
  // Reports live next to the drawing by default, which is where the user looks.
  const reportRoot = config.reportDir ? path.resolve(base, stripQuotes(config.reportDir)) : path.dirname(file);
  const workDir = path.join(reportRoot, '.slddrw-check', `${stem}-${timestamp()}`);
  fs.mkdirSync(workDir, { recursive: true });

  const digestPath = path.join(workDir, 'digest.json');
  await runExtractor(file, digestPath, config);

  const digestText = fs.existsSync(digestPath) ? fs.readFileSync(digestPath, 'utf8').trim() : '';
  if (!digestText) {
    throw new Error('提取失败：SolidWorks 没有返回数据（可能被占用、弹窗阻塞或超时）。请关闭弹窗后单独重试这张图纸。');
  }
  const digest = JSON.parse(digestText);
  if (!digest.file || !digest.sheets?.length) {
    throw new Error(`提取结果缺少图纸数据：${JSON.stringify(digest.errors ?? [])}`);
  }

  const s = summarize(digest);
  const digestForPrompt = buildDigestForPrompt(digest, s);
  const prompts = buildPrompts(checklist, digest, digestForPrompt, s.facts);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`判定超时（${config.timeoutMs} ms）`)), config.timeoutMs);
  let content = '';
  let parsed;
  try {
    const attempt = async (cfg, userText) => {
      try {
        return await callLlm(ctx, selection, cfg, prompts.system, userText, controller.signal);
      } catch (err) {
        if (/reasoning|思考|INVALID_REQUEST/i.test(String(err && err.message))) {
          return callLlm(ctx, selection, { ...cfg, reasoningEffort: '' }, prompts.system, userText, controller.signal);
        }
        throw err;
      }
    };
    const first = await attempt(config, prompts.user);
    content = first.text;
    try {
      if (!String(content).trim()) throw new Error('模型返回空内容');
      parsed = parseJsonLoose(content);
    } catch {
      // Reasoning models can spend the whole budget on thinking and return no text;
      // retry once without reasoning and with a larger budget before giving up.
      const retryUser = `${prompts.user}\n\n上一次没有返回可解析的 JSON。请直接输出一个 JSON 对象，键为 overall、summary、items，不要任何其他文字。`;
      const retryCfg = {
        ...config,
        reasoningEffort: '',
        maxTokens: Math.max(4000, Number(config.maxTokens || 0) * 2),
      };
      const second = await attempt(retryCfg, retryUser);
      content = second.text;
      if (!String(content).trim()) throw new Error('模型返回空内容（重试后仍为空，请换模型或提高 maxTokens）');
      parsed = parseJsonLoose(content);
    }
  } finally {
    clearTimeout(timer);
  }

  const result = normalizeResult(parsed, checklist);
  applyFactGuards(result.items, s.facts);
  result.counts = { pass: 0, fail: 0, uncertain: 0 };
  for (const it of result.items) result.counts[it.status] += 1;
  result.overall = result.counts.fail > 0 ? 'fail' : result.counts.uncertain > 0 ? 'warning' : 'pass';
  if (result.overall === 'fail' && !/不符合/.test(result.summary)) {
    const failed = result.items.filter((it) => it.status === 'fail').map((it) => it.title).slice(0, 4).join('、');
    result.summary = `存在 ${result.counts.fail} 项不符合：${failed}`;
  }
  const reportPath = writeReport(workDir, digest, result, {
    model: modelLabel,
    checklist,
    facts: s.facts,
  });

  if (args.openArtifacts !== false) {
    fs.writeFileSync(path.join(workDir, 'result.json'), JSON.stringify(result, null, 2), 'utf8');
  }

  return {
    ok: true,
    drawing: file,
    model: modelLabel,
    overall: result.overall,
    summary: result.summary,
    counts: result.counts,
    items: result.items,
    facts: s.facts,
    artifacts: { workDir, digest: digestPath, report: reportPath },
    reportPath,
    warnings: digest.errors ?? [],
  };
}

// DSH validates every tool result as "lossless JSON": undefined values, non-finite
// numbers, functions and symbols fail that check and the WHOLE result is rejected —
// hiding the real per-drawing errors. Sanitizing at the return makes one stray
// undefined (e.g. buried in facts) impossible to void the entire output.
function sanitizeJson(value) {
  if (value === undefined) return null;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((item) => sanitizeJson(item));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (val === undefined) continue; // JSON.stringify would drop the key: lossy
      out[key] = sanitizeJson(val);
    }
    return out;
  }
  return null; // functions, symbols, bigints and anything else non-serializable
}

// Batch summary payload. Every field defaults explicitly so a fully failed batch (or
// a failure listed first) never leaves undefined holes in the tool output.
function buildBatchPayload(results, modelLabel, batch) {
  const first = results.find((r) => r.ok) ?? results[0] ?? {};
  return {
    ok: results.length > 0 && results.every((r) => r.ok),
    drawing: first.drawing ?? null,
    model: modelLabel,
    overall: first.overall ?? null,
    summary: first.summary ?? '',
    counts: first.counts ?? null,
    items: first.items ?? [],
    facts: first.facts ?? null,
    artifacts: first.artifacts ?? null,
    reportPath: first.reportPath ?? null,
    warnings: first.warnings ?? [],
    results,
    batch,
  };
}

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig ?? {}) };
  ctx.effect(() => {
    const dispose = ctx.tools.register({
      name: 'slddrw_standard_check',
      description:
        '检查 SolidWorks 工程图（.SLDDRW）是否符合制图规范：通过 SolidWorks API 静默读取（不保存、不改图纸）图幅、比例、视图、尺寸、公差、注释、符号、明细栏、图层等结构化数据，交给 DSH 当前选择的模型（可在插件配置里指定 provider/model）逐项判定 GB/T 规范符合性，返回逐项结论并生成 Markdown 报告。支持传文件、目录或通配符；不传路径时自动搜索工作区；上百张图纸可用 limit/offset 分批。不导出、不读取图片。判定（检查）模型可与生成任务的主模型不同：默认 modelMode=ask 时工具会在启动 SolidWorks 之前返回 needModelChoice 选项，需向用户转述并在其选择后带 modelMode（或 provider/model）重新调用；也可在插件配置中固定 API 或本地模型节省 token。',
      parameters: {
        type: 'object',
        properties: {
          drawing: {
            type: 'string',
            description:
              '要检查的图纸：可以是 .SLDDRW 文件路径、一个目录、或通配符（如 D:\\图纸\\**\\*.SLDDRW）。省略时自动在工作区（root）下查找。路径可带引号，工具会自动去掉。',
          },
          root: {
            type: 'string',
            description: '图纸所在根目录，默认是当前工作区。配合 limit/offset 可分批检查上百张图纸。',
          },
          limit: {
            type: 'number',
            description: '本次最多检查几张（默认 1，最大 10）。目录/通配符输入时按顺序取前 limit 张。',
          },
          offset: {
            type: 'number',
            description: '跳过前 offset 张（默认 0），用于分批续跑。结果里的 batch.nextOffset 可直接用作下一次的 offset。',
          },
          nameFilter: {
            type: 'string',
            description: '可选：只检查文件名包含该字符串的图纸（不区分大小写），例如 "8D.070"。',
          },
          checklist: {
            type: 'string',
            description: '可选：自定义检查项 JSON 文件路径；缺省使用内置 GB/T 检查项（standards/gbt-drawing.json）。',
          },
          openArtifacts: {
            type: 'boolean',
            description: '是否在报告目录中保留提取数据 digest.json 与 result.json（默认 true）。',
          },
          modelMode: {
            type: 'string',
            enum: ['ask', 'api', 'local', 'dsh', 'custom'],
            description: '判定（检查图纸）模型的选择方式，可与生成任务的主模型不同：ask=先向用户询问（默认，返回选项后重调）；api=用插件配置的 apiProvider/apiModel；local=用配置的 localProvider/localModel；dsh=沿用 DSH 当前选择的模型；custom=用本次传入的 provider/model。',
          },
          provider: {
            type: 'string',
            description: '可选：本次判定使用的 LLM provider（如 lmstudio、deepseek）。与 model 同时传入时优先级最高。',
          },
          model: {
            type: 'string',
            description: '可选：本次判定使用的模型 id。与 provider 同时传入时覆盖一切默认与配置。',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            overall: { type: 'string' },
            summary: { type: 'string' },
            counts: { type: 'object' },
            items: { type: 'array' },
          },
        },
        render(args, value) {
          if (value && value.needModelChoice) {
            const opts = Array.isArray(value.options) ? value.options : [];
            const lines = opts.map((o, i) => {
              if (o.mode === 'custom') return `${i + 1}. 自定义：直接给出 provider 和 model`;
              return `${i + 1}. ${o.label ?? o.mode}：${o.provider ?? ''}/${o.model ?? ''}`;
            });
            const reason = value.reason ? `\n原因：${value.reason}` : '';
            return [{
              type: 'text',
              text: `⚠️ ${value.prompt ?? '请选择检查判定用的模型'}（这不是错误，SolidWorks 尚未启动）${reason}\n${lines.join('\n')}\n请向用户转述以上选项，用户选择后带 modelMode（或 provider/model）重新调用本工具。`,
            }];
          }
          const icon = (s) => (s === 'pass' ? '✅' : s === 'fail' ? '❌' : '⚠️');
          const results = Array.isArray(value.results) ? value.results : [];
          if (results.length > 1 || (results.length === 1 && !results[0].ok)) {
            const lines = results.map((r) => {
              if (!r.ok) return `❌ ${r.drawing ?? ''}：${r.error ?? '失败'}`;
              return `${icon(r.overall)} ${r.drawing ?? ''}：通过 ${r.counts?.pass ?? 0} / 不符合 ${r.counts?.fail ?? 0} / 待确认 ${r.counts?.uncertain ?? 0}`;
            });
            const b = value.batch ?? {};
            const tail = b.remaining > 0
              ? `\n还有 ${b.remaining} 张未检查，下次用 offset=${b.nextOffset} 继续。`
              : '';
            return [{ type: 'text', text: `工程图规范性检查（${value.model ?? ''}）\n${lines.join('\n')}${tail}` }];
          }
          const head = `工程图规范性检查：${value.drawing ?? ''}（${value.model ?? ''}）`;
          const body = (value.items ?? [])
            .map((it) => `${icon(it.status)} ${it.title}：${it.evidence || it.status}`)
            .join('\n');
          return [{ type: 'text', text: `${head}\n通过 ${value.counts?.pass ?? 0} / 不符合 ${value.counts?.fail ?? 0} / 待确认 ${value.counts?.uncertain ?? 0}\n${body}\n报告：${value.reportPath ?? ''}` }];
        },
      },
      timeoutMs: config.timeoutMs,
      async execute(rawArgs, exec) {
        const args = rawArgs ?? {};
        const base = await resolveBase(ctx, exec, args.root);

        let spec = args.drawing ?? args.path ?? args.file ?? args.drawingPath ?? args.slddrw ?? args.folder ?? args.dir;
        if (Array.isArray(spec)) {
          if (spec.length !== 1) {
            throw new Error(`一次调用最多检查 10 张图纸；收到 ${spec.length} 个路径。请用 root + limit/offset 分批，或逐张调用。`);
          }
          spec = spec[0];
        }
        spec = stripQuotes(spec);

        // Accept a file, a directory, a glob, or nothing (search the workspace root).
        let candidates = [];
        if (spec && /[*?]/.test(spec)) {
          const absGlob = path.isAbsolute(spec) ? spec : path.resolve(base, spec);
          candidates = expandGlob(absGlob);
          if (!candidates.length) throw new Error(`没有匹配到 .SLDDRW：${absGlob}。可先调用 slddrw_find_drawings 列出图纸。`);
        } else if (spec) {
          const full = path.isAbsolute(spec) ? spec : path.resolve(base, spec);
          if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
            candidates = walkDrawings(full, args.nameFilter);
            if (!candidates.length) throw new Error(`${full} 下没有找到 .SLDDRW 文件。`);
          } else if (fs.existsSync(full)) {
            if (!/\.slddrw$/i.test(full)) throw new Error(`${full} 不是 .SLDDRW 工程图文件。`);
            candidates = [full];
          } else {
            throw new Error(`找不到工程图文件：${full}。可先调用 slddrw_find_drawings（root 传目录）列出所有 .SLDDRW，再挑选路径。`);
          }
        } else {
          candidates = walkDrawings(base, args.nameFilter);
          if (!candidates.length) throw new Error(`在 ${base} 下没有找到 .SLDDRW 文件。请用 root 指定图纸所在目录。`);
        }

        const offset = Math.max(0, Number(args.offset) || 0);
        const limit = Math.min(10, Math.max(1, Number(args.limit) || 1));
        const selected = candidates.slice(offset, offset + limit);
        const remaining = Math.max(0, candidates.length - offset - selected.length);

        const checklistPath = args.checklist
          ? path.resolve(base, stripQuotes(String(args.checklist)))
          : DEFAULT_CHECKLIST;
        if (!fs.existsSync(checklistPath)) throw new Error(`找不到检查项文件：${checklistPath}`);
        const checklist = JSON.parse(fs.readFileSync(checklistPath, 'utf8'));

        // Ask which model should judge the drawings BEFORE SolidWorks is launched, so
        // the question costs no extraction time. The agent relays the options to the
        // user and re-invokes with modelMode (or provider/model).
        const selection = resolveSelection(ctx, config, args);
        if (selection.needsChoice) {
          return sanitizeJson({
            ok: true,
            needModelChoice: true,
            prompt: '请选择检查判定用的模型（可与生成任务的主模型不同）',
            reason: selection.reason ?? '',
            options: Array.isArray(selection.options) && selection.options.length
              ? selection.options
              : buildModelOptions(ctx, config),
            batch: {
              root: base,
              found: candidates.length,
              offset,
              checked: 0,
              remaining: selected.length,
              nextOffset: offset,
            },
          });
        }
        const modelLabel = selection.provider && selection.model ? `${selection.provider}/${selection.model}` : '未选择';

        const results = [];
        for (const file of selected) {
          try {
            results.push(await runCheck(ctx, config, file, checklist, selection, modelLabel, base, args));
          } catch (err) {
            results.push({ ok: false, drawing: file, error: String((err && err.message) || err) });
          }
        }

        const batch = {
          root: base,
          found: candidates.length,
          offset,
          checked: selected.length,
          remaining,
          nextOffset: remaining > 0 ? offset + selected.length : null,
        };
        const payload = buildBatchPayload(results, modelLabel, batch);
        return sanitizeJson(
          results.length === 1 && results[0].ok ? { ...results[0], results, batch } : payload,
        );
      },
    });

    const disposeFind = ctx.tools.register({
      name: 'slddrw_find_drawings',
      description:
        '列出工作区或指定目录下的 SolidWorks 工程图（.SLDDRW），只做文件发现、不启动 SolidWorks、不调用模型，返回绝对路径列表，供 slddrw_standard_check 使用。root 省略时使用当前工作区。',
      parameters: {
        type: 'object',
        properties: {
          root: {
            type: 'string',
            description: '要搜索的根目录，默认当前工作区。',
          },
          nameFilter: {
            type: 'string',
            description: '可选：只返回文件名包含该字符串的图纸（不区分大小写），例如 "8D.070"。',
          },
          limit: {
            type: 'number',
            description: '最多返回多少条（默认 100，最大 500）。',
          },
          offset: {
            type: 'number',
            description: '跳过前 offset 条（默认 0）。',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            root: { type: 'string' },
            total: { type: 'number' },
            returned: { type: 'number' },
            paths: { type: 'array' },
          },
        },
        render(args, value) {
          const lines = (value.paths ?? []).map((p, i) => `${i + 1}. ${p}`);
          const tail = value.nextOffset ? `\n还有 ${value.remaining} 张，nextOffset=${value.nextOffset}` : '';
          return [{ type: 'text', text: `在 ${value.root} 下找到 ${value.total} 张 .SLDDRW\n${lines.join('\n')}${tail}` }];
        },
      },
      async execute(rawArgs, exec) {
        const args = rawArgs ?? {};
        const base = await resolveBase(ctx, exec, args.root);
        if (!fs.existsSync(base)) throw new Error(`目录不存在：${base}`);
        if (!fs.statSync(base).isDirectory()) throw new Error(`${base} 不是目录，请传 root 目录。`);
        const all = walkDrawings(base, args.nameFilter);
        const offset = Math.max(0, Number(args.offset) || 0);
        const limit = Math.min(500, Math.max(1, Number(args.limit) || 100));
        const paths = all.slice(offset, offset + limit);
        return sanitizeJson({
          root: base,
          total: all.length,
          returned: paths.length,
          offset,
          remaining: Math.max(0, all.length - offset - paths.length),
          nextOffset: all.length > offset + paths.length ? offset + paths.length : null,
          paths,
        });
      },
    });

    return () => {
      dispose();
      disposeFind();
    };
  });
}

export { summarize, buildDigestForPrompt, buildPrompts, normalizeResult, applyFactGuards, resolveSelection, buildModelOptions, sanitizeJson, buildBatchPayload };
